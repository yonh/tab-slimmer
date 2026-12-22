# 竖排标签栏 · Vertical Tabs Sidebar（WXT 版）

类 SupaSidebar 的浏览器扩展：竖直侧边栏展示当前所有标签页，**动态捕获**标签
创建/切换/关闭等事件，**统计高频访问**（激活次数 + 前台活跃时长 + 新鲜度衰减），
支持关注（⭐）、固定（📌）、休眠（🌙）与一键快速切换。

本目录是 **WXT 多浏览器工程**：一份源码，可编译 Chrome / Edge / Firefox 三个目标。
旧版 Chrome-only 手工结构不再作为活动代码维护。

Tagged GitHub releases in the parent TabSlimmer repository automatically build ZIP packages for Chrome/Chromium, Edge, and Firefox. See [Releases](https://github.com/yonh/tab-slimmer/releases/latest). GitHub-hosted ZIP updates do not silently replace Chromium extensions; normal automatic updates require Chrome Web Store or managed enterprise distribution. Firefox normal installation and updates require a Mozilla-signed package.

## 快速开始

要求 Node.js ≥ 18。

```bash
npm install
```

### Chrome / Edge

```bash
# Chrome
npm run build:chrome
# Edge
npm run build:edge
```

然后：

1. 打开 `chrome://extensions`（Edge 为 `edge://extensions`）；
2. 右上角打开 **开发者模式**；
3. 点击 **加载已解压的扩展程序**，选择本目录的 `.output/chrome-mv3/`
   （Edge 选择 `.output/edge-mv3/`）；
4. 点击工具栏扩展图标（或按 `Alt+S`），侧边栏即打开。

> Chrome 要求 ≥ 114（依赖原生 `chrome.sidePanel` API）。

### Firefox

```bash
npm run build:firefox
```

然后：

1. 打开 `about:debugging#/runtime/this-firefox`；
2. 点击 **临时载入附加组件**；
3. 选择 `.output/firefox-mv2/manifest.json`（或先 `npm run zip:firefox` 再安装
   `.output/vertical-tabs-wxt-*.zip`）；
4. 通过工具栏图标或 Firefox 的“视图 → 侧栏 → 竖排标签栏”打开侧边栏。

> Firefox 要求 ≥ 133。Firefox 侧边栏由 WXT 自动映射到 `sidebar_action`，
> 不依赖 Chrome 专属的 `sidePanel` API。
>
> **快捷访问页（新标签页接管）**：Chrome/Edge 安装后自动生效；Firefox 需要
> 在 `about:preferences#home` 的「新窗口与标签页 → 新标签页」中选择
> 「竖排标签栏」启用（首次打开快捷访问页时页面顶部也会给出引导横幅）。

### 开发模式

```bash
npm run dev:chrome    # Chrome 开发模式（自动重载）
npm run dev:edge      # Edge 开发模式
npm run dev:firefox   # Firefox 开发模式
```

### E2E 冒烟

```bash
npm run e2e   # 自动 build:chrome + 真实 Chromium 里加载扩展跑断言之旅
```

首次运行需先装浏览器二进制：`npx playwright install chromium`（会短暂弹出浏览器窗口，脚本结束自动关闭）。

## 功能

| 功能 | 说明 |
|---|---|
| 🔍 实时标签列表 | 监听 `tabs.on*` / `windows.on*` / `tabGroups.on*` 事件，任意窗口的标签增删改即时反映 |
| 🔥 高频访问 | 按站点统计激活次数与前台活跃时长（30s 心跳分段计时），frecency 热度分排序 Top N |
| ⭐ 关注 | 对标签“关注”后按 URL 持久化，关闭后仍可一键重开 |
| 📌 固定 / 🌙 休眠 | 一键 pin 标签；Chromium 下 `tabs.discard()` 休眠释放内存（Firefox 无此 API，按钮自动隐藏） |
| ⌨️ 键盘导航 | `Ctrl/Cmd+K` 搜索；`↑/↓` 选择；`Enter` 切换；`Ctrl/Cmd+W` 关闭；`Esc` 退出搜索 |
| 🪟 多窗口 + 分组 | 按窗口分栏展示；Chromium `tabGroups` 分组树可折叠（色点标识） |
| 🏠 快捷访问页 | 覆盖浏览器新标签页：全窗口标签按域名分组，方格/列表快速访问；hover 操作、右键菜单（休眠/关注/复制链接）、方向键+回车导航 |
| 📊 统计面板 | 侧边栏内查看 Top 10 时长/次数排行条 |
| ⚙ 设置 | 热度权重（时长/次数/新鲜度）、TopN、排除站点、导出统计 JSON、清空 |

## 目录结构

```
vertical-tabs-wxt/
├── wxt.config.ts               多浏览器 manifest 生成（Chrome sidePanel / Firefox sidebar_action）
├── package.json                构建脚本（build/zip/dev: chrome/edge/firefox）
├── lib/                        跨页面共享模块
│   ├── types.ts                TabSnapshot / HostStats / Settings / AppState 领域类型
│   ├── ui.ts                   favicon 兜底、HTML 转义、时长格式化
│   └── theme.css               深浅色设计变量（全部页面复用）
├── public/icon/                16/32/48/128 扩展图标
└── entrypoints/
    ├── background.ts           浏览器后台（MV3 Service Worker / Firefox 事件页面）：
    │                            · 事件监听 → 全量同步标签快照（storage 持久化，防后台回收）
    │                            · 活跃分段计时 + frecency 统计（按 host 聚合）
    │                            · alarms 30s 心跳冲刷计时
    │                            · 处理 UI 命令并广播状态
    ├── newtab/                 快捷访问页（chrome_url_overrides.newtab，多浏览器自动配置）
    │   ├── index.html
    │   ├── main.ts             域名分组网格/列表渲染、窗口筛选、折叠与偏好持久化、右键菜单、键盘导航
    │   └── style.css
    ├── sidepanel/              侧边栏页面（Chromium: side_panel；Firefox: sidebar_action）
    │   ├── index.html
    │   ├── main.ts             无状态渲染器：搜索、分组树、高频/关注/固定区、键盘导航
    │   └── style.css           样式（自动深浅色）
    └── options/                设置页
        ├── index.html
        └── main.ts             权重归一化、导出、清空、重置
```

## 多浏览器差异

| 能力 | Chrome / Edge | Firefox |
|---|---|---|
| UI 承载 | `chrome.sidePanel`，点击工具栏图标直接打开 | WXT 自动生成 `sidebar_action`；工具栏图标切换侧边栏 |
| 后台 | MV3 Service Worker | WXT 自动生成 MV2 事件页面 |
| favicon | `/_favicon/`（`favicon` 权限） | 直接使用 `tab.favIconUrl`，失败显示占位图 |
| tabGroups | `tabGroups` 权限，支持分组树 | 能力检测；不支持的版本按未分组渲染 |
| 休眠 🌙 | `tabs.discard()` | 无此 API，操作按钮隐藏 |
| 快捷键 | `Alt+S`（`_execute_action`） | 命令可安装后在 `about:addons` 手动分配 |

## 核心机制速览

- **单一事实源**：background 镜像浏览器标签状态并广播给侧边栏，UI 全量重绘；
- **分段计时**：`onActivated`/`onFocusChanged`/URL 变化时结算上一活跃分段（时长累加到 host），
  30s 心跳 checkpoint，防止后台被回收丢失计时；
- **热度分**：`score = 0.45·log₂(1+分钟数) + 0.35·log₂(1+次数) + 0.20·e^(-Δ天/7)`
  （权重可在设置页调整）；
- **防重复计数**：同一标签的连续事件（切窗口时 `onActivated` 与 `onFocusChanged`
  都会触发）通过“同 tabId 分段续期”去重；浏览器失焦→重新聚焦不算一次访问；
- **统计实体按 host**：tabId 会被浏览器复用，host 才是稳定统计键。

## 已知限制（与旧版保持一致）

- 统计仅覆盖 http/https 页面（内部页如 `chrome://`、`about:` 只展示不统计）；
- 侧边栏关闭期间统计照常工作（在 background 完成），UI 广播无人接收会静默丢弃；
- 未做虚拟列表，标签数达到数百级时渲染性能一般；
- 隐身窗口默认不启用（可在扩展详情页手动允许，统计会随 storage 会话隔离）。
