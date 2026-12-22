import { readFileSync } from 'node:fs';
import { defineConfig } from 'wxt';

const pkgVersion = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
).version as string;

// 一份源码，多浏览器构建：
//   npm run build          → .output/chrome-mv3
//   npm run build:edge     → .output/edge-mv3
//   npm run build:firefox  → .output/firefox-mv2
export default defineConfig({
  manifest: ({ browser }) => {
    const isFirefox = browser === 'firefox';
    return {
      name: '竖排标签栏 Vertical Tabs Sidebar',
      description:
        '竖直侧边栏展示所有标签页，统计高频访问标签（激活次数 + 活跃时长），支持关注/固定/休眠与快速切换。',
      version: pkgVersion,
      permissions: [
        'tabs',
        'storage',
        'alarms',
        'history',
        'idle',
        // Firefox 86+ 要求扩展页面的 WebSocket 连接持有目标 host 权限
        // （Chromium 对 WS 不校验），桌面伴侣桥 ws://127.0.0.1:9360 需显式声明；
        // *:// 覆盖 ws 被规范为 http 校验的情形。
        // sidePanel 由 WXT 检测 sidepanel entrypoint 自动添加（Chromium only）。
        // favicon/_favicon 与 tabGroups 均为 Chromium 专属权限，不能写入 Firefox manifest。
        ...(isFirefox ? ['ws://127.0.0.1/*', '*://127.0.0.1/*'] : ['tabGroups', 'favicon']),
      ],
      action: {
        default_title: '打开竖排标签栏',
        default_icon: {
          16: 'icon/16.png',
          32: 'icon/32.png',
        },
      },
      icons: {
        16: 'icon/16.png',
        32: 'icon/32.png',
        48: 'icon/48.png',
        128: 'icon/128.png',
      },
      // spec「Multi-Browser Model」：manifest 层明确禁止无痕窗口访问
      incognito: 'not_allowed',
      commands: isFirefox
        ? {
            // Firefox MV2 的工具栏快捷键专用命令名是 _execute_browser_action。
            _execute_browser_action: {
              description: '打开/聚焦竖排标签栏',
            },
            // 票据 15/spec「可配置快捷键」：一键收纳当前窗口
            'capture-window': {
              description: '收纳当前窗口标签到资料库',
            },
          }
        : {
            _execute_action: {
              suggested_key: { default: 'Alt+S' },
              description: '打开/聚焦竖排标签栏 (Alt+S)',
            },
            'capture-window': {
              suggested_key: { default: 'Alt+Shift+S' },
              description: '收纳当前窗口标签到资料库 (Alt+Shift+S)',
            },
          },
      ...(browser === 'chrome' ? { minimum_chrome_version: '114' } : {}),
      browser_specific_settings: isFirefox
        ? {
            gecko: {
              id: 'vertical-tabs-sidebar@wxt.local',
              strict_min_version: '133.0',
              data_collection_permissions: { required: ['none'] },
            },
          }
        : undefined,
    };
  },
});
