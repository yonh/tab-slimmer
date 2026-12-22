# 快捷访问页（Quick Access Page）

覆盖浏览器新标签页的扩展页面：一屏方格/列表渲染全部标签，按域名分组，供快速访问。侧边栏保留 🏠 入口跳转。

## 决策依据

- ADR-0001：快捷访问页覆盖浏览器新标签页（`chrome_url_overrides.newtab`，WXT `entrypoints/newtab/` 自动配置）
- ADR-0002：v1 只做域名分组，功能分类（functional category）暂缓，UI 预留灰显切换

## v1 范围

- 覆盖新标签页；侧边栏 🏠 按钮 → 新标签页打开
- 全窗口标签合并；顶部窗口 chips 筛选（ephemeral，不持久化）
- v1 纯标签网格（不混入高频站点 strip，后续迭代候选）
- 默认方格卡片，可切列表，偏好持久化到独立键 `homePrefs`（storage.local）
- 分组：按域名，跨窗口合并；无 host 页面归「浏览器内部页」兜底组
- 组排序：组内最新访问时间降序；组内标签：最近访问降序 + 固定置顶
- 组标题点击折叠/展开，折叠状态持久化
- 卡片点击激活；hover 关/固定/静音；右键菜单（冻结/关注/复制链接）
- 无搜索框；方向键+回车键盘导航
- 空状态引导文案；Firefox 首次引导横幅（需在浏览器设置启用接管）
- 分组切换 UI 预留「按功能分类」灰显按钮（PENDING）

## 工程约束

- 共享 `lib/` 模块：类型（TabSnapshot/HostStats）+ favicon 兜底 + escapeHtml/fmtMs + CSS 变量设计系统，sidepanel/options/home 复用
- 保持 vanilla TS + innerHTML 风格；background 零改动（get-state / state 广播现成）