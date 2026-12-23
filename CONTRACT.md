# TabSlimmer 协同实现契约（CONTRACT.md）

目标：基于既有 vertical-tabs-client 的已审查核心逻辑，维护独立精简桌面程序 **TabSlimmer**，**只保留两项核心能力**：
1. 耐久存档用户浏览记录（`links`、`page_appearances`、`visits`、`recording_sessions`、`excluded_hosts`、`links_fts`）。
2. 安全精简模式（按 ADR-0004 及五轮审查加固规则自动关闭久未使用的后台标签，双证据证实后写入 `autoclose_log`）。

`vertical-tabs-client` 作为只读参考；`vertical-tabs-wxt` 仅在扩展桥接协议需要同步时修改。

---

## 1. 基础标识与文件分工

- 目录：当前 Git 仓库根目录
- 产品名：`TabSlimmer`；窗口标题：`精简标签 · TabSlimmer`；默认尺寸 `760x560`（min `420x360`）
- Tauri identifier：`com.verticaltabs.slimmer`（**严禁**与 `com.verticaltabs.client` 相同，避免污染旧库）
- Cargo package：`tab-slimmer`；lib crate：`tab_slimmer_lib`
- 数据库文件：`<app_data_dir>/slimmer.db`（全新 `1.0.0.sql`，不兼容也不迁移旧 `library.db`）
- Vite dev port：`5175`（`strictPort: true`，避开旧客户端 `5174`）
- WS 监听地址：默认 `127.0.0.1:9360`（兼容 `vertical-tabs-wxt` 零改动接入；支持环境变量 `VT_WS_ADDR`、`VT_AUTOCLOSE_SCAN_SECS`、`VT_DATA_DIR`）

---

## 2. 彻底裁掉（不得带入新项目）

- AI 助手（`chat/*`）、新标签页（`home-view`）、热度统计（`stats-view` / `frecency`）
- 完整竖排标签侧边栏管理（`tabs-view` 分组/拖拽等）
- 一键收纳批次（`capture.rs`、`capture_batches`、`capture_items`、`capture_request`）
- 回收站与保留策略（`trash.rs`、`trash`、`retention_policy`、`deleted_at`）
- 完整备份/恢复页/导出中心（`backup.rs`、`restore.rs`、`export.rs`、`recovery-*`）
- 演示 Mock 数据（`mock-data.ts`）、Tabler/Material 图标字体（前端只用 `lucide` 或内联 SVG）
- `favicons` BLOB 表、`capture_policy` 表（访问空闲阈值固定常量 300s 即可）

---

## 3. 最小 SQLite Schema（`src-tauri/migrations/1.0.0.sql`）

时间一律 UTC unix 秒；启用 WAL、`foreign_keys = ON`、`busy_timeout`。保留 `schema_migrations` 与 `migrate.rs` 校验/保护备份机制。

必须包含的表：
1. `browser_sources(browser PK IN ('chrome','edge','firefox'), display_name, last_connected_at, last_state)`（预置三行）
2. `recording_sessions(id PK, browser FK, connection_session_id, started_at, last_seen_at, ended_at, end_reason CHECK IN ('clean','interrupted'))`
3. `links(id PK, url_hash, url, host, latest_title, first_seen_at, last_seen_at, UNIQUE(url_hash, url))` + 索引 `host`, `last_seen_at`
4. `page_appearances(id PK, link_id FK, browser FK, connection_session_id, tab_id, window_id, tab_index, observed_at, ended_at, origin CHECK IN ('live_event','reconnect_snapshot'), tab_group_title, tab_group_color)` + 索引 `(link_id, observed_at)`
5. `visits(id PK, link_id FK, page_appearance_id FK, browser FK, started_at, ended_at, last_seen_at, tz_offset_min, url_snapshot, title_snapshot, interrupted)` + 索引 `(link_id, started_at)`, `started_at`, `ended_at`
6. `excluded_hosts(host PK)`（隐私排除站点：写路径不入库、投影无 `link_id`、查询/日志均过滤、永不自动关闭）
7. `autoclose_settings(id PK CHECK(id=1), enabled DEFAULT 0, after_seconds DEFAULT 300 CHECK(>=60 AND <=3600), paused_until DEFAULT 0, allowed_browsers DEFAULT '[]', updated_at)`（预置 id=1）
8. `autoclose_whitelist(host PK, created_at)`
9. `autoclose_log(id PK AUTOINCREMENT, link_id FK ON DELETE CASCADE, url, title, host, browser, closed_at)` + 索引 `closed_at DESC`
10. `schema_migrations(version PK, checksum, applied_at)`
11. `links_fts`（FTS5 纯派生索引：`link_id UNINDEXED, title, url, host`）

---

## 4. 精简模式必须保留的全部安全不变量（参考 ADR-0004 & Round 1–5）

1. 默认关闭：`enabled = false`，`sleep_enabled = false`，`allowed_browsers = []`（精确匹配 `chrome`/`edge`/`firefox`）。
2. 身份 pinning：每连接以首份成功快照确定 `lean_browser`；后续快照/事件若来源不符，`lean_identity_mismatch = true` 永久禁止该连接执行自动化。
3. 连接宽限期：`connection_ready` 后按单调时钟 `Instant` 分别等满 `after_seconds` 和 `sleep_after_seconds` 才恢复对应规则。
4. 失步门控：`reload_live` 失败或事件批 NACK 时置 `projector_reload_ok = false` 并请求重发快照，期间停止扫描。
5. 使用证据只增不减：`active_changed`（含同窗口旧活动标签停用时刻）与快照/upsert `lastAccessAt` 毫秒换算秒取最大值；upsert 仅在空缺时播种 active。
6. 豁免裁决：活动标签 / 每窗口 `last_use` 最新者（平局三级裁决：last_use 大 → active 优先 → tab_id 小，防整窗关闭） / 固定标签 / 已保持标签 / 未静音播放标签 / 非 `http(s)` / 无 `link_id` / 在 `excluded_hosts` / 在 `autoclose_whitelist`（精确或子域后缀） / 证据未知或未满对应闲置时长。
7. 独立协议命令：归档发送 `autoclose-close-tab`（`freshGraceSeconds: 15`），休眠发送 `autosleep-discard-tab`（`freshGraceSeconds: sleep_after_seconds`），均携带 `tabId`, `expectUrl`。**入队前与设置保存共锁复核设置未变且未暂停**。扩展串行复核后执行；旧扩展拒绝不认识的自动休眠命令。手动 `ext_command` 拒绝这两种内部命令。
8. 扫描节流：每标签每动作冷却 300s，每轮上限 32，跳过滞后周期不补发（防休眠唤醒连发）；`autoclose_cooldown` 超过 512 时清理过期项。
9. 双证据归因（`AutocloseAttribution`）：同时匹配 `command-result ok:true` 与已提交 `tab_closed` 事件（相同 `tab_id`、TTL 过期、容量上限 fail-closed）才写入 `autoclose_log`。
10. 扫描前实时复核 DB：`autoclose_recoverable_links` 确认 `links` 存在且不在 `excluded_hosts`；`excluded_hosts_set` 更新后同步刷新投影内存态/或扫描时直接查 `excluded_hosts` 确保立即生效。
11. 隐私边界：实时标签 favicon 不发往任何外部 favicon 服务；前端一律只用有效本地/标签自带非外链或占位图（最安全直接用统一本地占位/单色 SVG）。
12. 自动休眠只调用浏览器的 discard，不移除标签，也不写自动关闭日志。浏览器或扩展不支持时不降级为移除。
13. `capture_request`（旧扩展一键收纳）：明确返回 `{ type: "capture_result", request_id, ok: false, error: "capture_unsupported" }`（不静默丢弃、不崩溃）。

---

## 5. 精确前后端契约（Tauri Commands & Events）

注意 Tauri v2 默认参数映射：JS 调用传 camelCase，Rust 参数写 snake_case。以下明确列出 JS 调用示例。

### 5.1 Commands

1. `set_always_on_top` — JS: `{ on: boolean }` → `void`
2. `app_info` — JS: `{}` →
   ```ts
   interface AppInfo {
     data_dir: string;
     db_path: string;
     schema_version: string;
     ws_addr: string;
     db_state: 'ok' | 'error';
     db_error: string;
   }
   ```
3. `autoclose_get` — JS: `{}` → `AutocloseSettings`
4. `autoclose_set` — JS: `{ settings: AutocloseSettingsPatch }` → `AutocloseSettings`
   ```ts
   interface AutocloseSettings {
     enabled: boolean;
     after_seconds: number;
     sleep_enabled: boolean;
     sleep_after_seconds: number;
     paused_until: number;
     whitelist: string[];
     allowed_browsers: string[];
   }
   type AutocloseSettingsPatch = Partial<AutocloseSettings>;
   ```
   （成功后后端广播 `autoclose-settings-changed` 事件。）
5. `autoclose_recent_log` — JS: `{ limit?: number }` → `AutocloseSummary`
   ```ts
   interface AutocloseLogEntry {
     id: number;
     link_id: number;
     url: string;
     title: string;
     host: string;
     browser: string;
     closed_at: number;
   }
   interface AutocloseSummary {
     today_count: number;
     recent: AutocloseLogEntry[];
   }
   ```
6. `excluded_hosts_get` — JS: `{}` → `string[]`
7. `excluded_hosts_set` — JS: `{ hosts: string[] }` → `string[]`
   （归一化 trim/小写/去空/去重，单事务替换，广播 `library-changed` = `"excluded"`。）
8. `archive_links` — JS: `{ from?: number | null, to?: number | null, query?: string | null, host?: string | null, browser?: string | null, autoclosedOnly?: boolean | null, limit?: number | null }` → `ArchiveLink[]`
   - Rust 签名参数：`from: Option<i64>, to: Option<i64>, query: Option<String>, host: Option<String>, browser: Option<String>, autoclosed_only: Option<bool>, limit: Option<usize>`
   - `query`: 非空时优先 FTS5（安全转义防语法错误）或字面量 `instr()` 匹配 `title/url/host`（绝不把用户输入解释为 LIKE/GLOB 通配模式）。
   - `host`: 精确匹配或子域后缀（`substr` 等值实现）。
   - `browser`: 仅返回至少有一条 `page_appearances.browser = browser` 的链接。
   - `limit`: 默认 200，夹紧 `[1, 500]`；结果按 `last_seen_at DESC, id DESC`。
   - 永远排除 `excluded_hosts`。
   ```ts
   interface ArchiveLink {
     id: number;
     url: string;
     host: string;
     title: string;
     first_seen_at: number;
     last_seen_at: number;
     browsers: string[];
     autoclose_count: number;
     last_autoclosed_at: number | null;
   }
   ```
9. `archive_stats` — JS: `{}` →
   ```ts
   interface ArchiveStats {
     total_links: number;
     total_visits: number;
     today_autoclosed: number;
     active_sessions: number;
   }
   ```
10. `open_urls` — JS: `{ urls: string[], target?: string | null }` → `{ opened: number }`
    （仅允许 `http://`、`https://`；`target`: `'chrome' | 'edge' | 'firefox' | 'chromium' | 'system'`，缺省 `'system'`）
11. `ext_status` — JS: `{}` →
    ```ts
    interface ExtStatusInfo {
      status: 'live' | 'offline';
      connections: number;
      browsers: string[];
      ws_addr: string;
    }
    ```
12. `ext_command` — JS: `{ command: Record<string, unknown>, connectionSessionId?: string | null }` → `string`
    - Rust 参数：`command: serde_json::Value, connection_session_id: Option<String>`
    - 拒绝 `autoclose-close-tab` 和 `autosleep-discard-tab`（只能由后端扫描引擎发出）。
13. `live_tabs_snapshot` — JS: `{}` → `LiveStatePayload[]`
    （前端启动或设置变动时主动拉取全部在线连接的当前投影快照，避免错过早期事件。）
14. `autostart_status` — JS: `{}` → `{ supported: boolean; enabled: boolean; reason: string }`
15. `set_launch_at_login` — JS: `{ enabled: boolean }` → `void`
16. `detect_browsers` — JS: `{ apps: string[] }` → `string[]`
17. `open_ext_page` — JS: `{ app: string, url: string }` → `void`
18. `reveal_build_directory` — JS: `{ path: string }` → `void`
19. `reveal_data_dir` — JS: `{}` → `void`
20. `quit_app` — JS: `{}` → `void`；结束活跃采集会话并退出桌面进程。

### 5.2 Events（后端 → 前端）

1. `ext-status`: `'live' | 'offline'`
2. `ext-event`: JSON 字符串，核心两类：
   - `live_state`:
     ```ts
     type TabProtection =
       | 'active'
       | 'window_freshest'
       | 'pinned'
       | 'audible'
       | 'non_http'
       | 'no_record'
       | 'excluded'
       | 'whitelisted'
       | 'unknown_use'
       | 'none';

     interface LiveTab {
       id: number;
       windowId: number;
       index: number;
       url: string;
       title: string;
       favIconUrl?: string;
       host: string;
       status: string;
       pinned: boolean;
       muted: boolean;
       audible: boolean;
       discarded: boolean;
       active: boolean;
       lastAccessAt?: number;
       lastUseSec: number | null;
       hasLink: boolean;
       protection: TabProtection;
     }

     interface LiveStatePayload {
       type: 'live_state';
       connection_session_id: string;
       browser: string;
       browser_product?: 'chrome' | 'chromium' | 'chrome_family' | 'edge' | 'firefox';
       lean_allowed: boolean;
       paused: boolean;
       grace_remaining_secs: number; // 归档连接保护期（秒）
       sleep_allowed?: boolean; // 休眠独立授权、开关及连接就绪状态
       sleep_grace_remaining_secs?: number; // 休眠连接保护期（秒）
       tabs: LiveTab[];
     }
     ```
   - `connection_ended`: `{ type: 'connection_ended'; connection_session_id: string }`
3. `autoclose-closed`: `{ link_id: number; url: string; title: string; host: string; browser: string; closed_at: number }`
4. `library-changed`: `'snapshot' | 'events' | 'autoclose' | 'settings' | 'excluded'`
5. `autoclose-settings-changed`: `AutocloseSettings`（供托盘切换与多视图同步）
6. `tray-notice`: `string`（例如托盘尝试开启自动休眠或自动归档但未授权浏览器时，唤醒窗口并提示原因）

### 5.3 实时浏览器产品标识

- 快照 `browser` 继续表示归档与精简授权所用的兼容来源：`chrome` / `edge` / `firefox`。
- 快照可选携带 `browser_product`，只用于当前标签展示和筛选。Chrome 构建通过 UA Client Hints 品牌区分 `chrome` 与 `chromium`；无法可靠识别时报告 `chrome_family`，UI 显示“Chrome 系（未识别）”。Edge 与 Firefox 按扩展构建目标报告。
- 缺少该字段的旧扩展按 `chrome_family` 处理，避免把 Chromium 误标成 Chrome。该字段不改变数据库浏览器来源、精简模式授权或自动关闭策略。

---

## 6. 托盘菜单与生命周期

- 关闭主窗口一律 `HideToTray`，后台继续采集与精简。
- 托盘菜单项：
  1. `显示主窗口`
  2. `自动休眠：已开启 / 已关闭` 与 `自动归档：已开启 / 已关闭` 分别切换；启用任一项时若 `allowed_browsers` 为空，拒绝开启、显示主窗口并发 `tray-notice` 提示先授权浏览器
  3. `关闭全部自动化`（任一项开启时可点，保留已有时长与授权）
  4. `暂停 30 分钟`（两项同时暂停，暂停中切换为 `恢复自动化`）
  5. `退出`（真正退出并收尾所有 `recording_sessions`）
- 托盘 tooltip 分别反映休眠、归档和今日已关计数（如 `精简标签 · 休眠开 / 归档关 · 今日已关 N`）。

---

## 7. 前端 UI 范围（MCode 负责）

- 单窗口无侧边栏导轨，沿用 `vertical-tabs-client/src/theme.css` 深浅色自适应令牌风格，紧凑清爽。
- **顶部常驻栏**：品牌名 + 三态连接状态圆点（点击弹出安装/加载 `vertical-tabs-wxt` 引导弹窗，复用 `browser-registry.ts` 思路）+ 置顶按钮 + 设置齿轮按钮。
- **顶部标签自动化控制条**（常驻）：
  - 「关闭自动化」同时关闭两项规则，不改变授权和时长。
  - 自动休眠与自动归档各有独立开关和闲置阈值。未授权且关闭时不可开启；两项均到期时优先归档。
  - 浏览器授权复选框 `Chrome / Edge / Firefox`
  - 暂停 30 分钟 / 1 小时 / 恢复按钮
  - 一行状态统计：当前在线 `N` 个标签 · 存档 `K` 条 · 今日自动关闭 `M` 个
- **主体 3 个轻量 Tab**：
  1. **浏览存档（默认）**：搜索框 + 快捷时间（全部 / 最近 1 小时 / 今天 / 7 天 / 30 天）+ 浏览器筛选 + 仅自动关闭筛选。每行显示标题、站点、来源浏览器、最近时间，右侧单个主操作按钮按实时投影自动区分 **「定位」**（在线，调 `ext_command` `activate-tab`，绝不重开副本）或 **「重开」**（已关闭，调 `open_urls` 优先用原浏览器）。
  2. **自动关闭日志**：显示今日关闭计数与最近明细（最多 100 条），每行一键重开。
  3. **当前标签**：按浏览器/窗口列出当前实时标签，明确显示保护徽标（活动 / 窗口最新 / 固定 / 有声 / 白名单 / 排除 / 非网页 / 无留痕 / 证据未知）或下一项自动动作的倒计时，分别考虑休眠与归档的连接保护期、授权和暂停；同到期归档优先，已休眠标签仍显示归档状态；提供「定位」按钮。
- **设置弹窗**：站点白名单（换行/逗号分隔）、隐私排除站点、开机自启动开关、数据目录路径与「在 Finder 打开」按钮、WS 监听地址展示、数据库健康状态。
- **严禁**：不造假 Mock 数据（仅依赖真实 Tauri API，非 Tauri 环境如实提示在桌面端运行）、不发任何外部 favicon 请求、对用户所有动态文本严格 HTML 转义、保留至少针对纯逻辑（链接匹配/保护文案/归一化/筛选/URL 状态）的 vitest 单测。
