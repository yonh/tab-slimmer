# 08 — E2E 冒烟脚本入库

**What to build:** 把抓到「#view-seg 启动崩溃」问题的那套 Playwright 冒烟验证收进仓库：`scripts/e2e/newtab-smoke.cjs`，一条 `npm run e2e` 命令自动构建 Chrome 产物并在真实 Chromium（有头，扩展加载）里跑通——验证新标签页渲染标签、方格/列表切换与折叠持久化、点击卡片激活、功能分类归属生效；页面出现任何报错或断言失败时以非零码退出。

**Blocked by:** 02（骨架）

**Status:** ready-for-agent

- [ ] `npm run e2e` 一键跑通（自动 build:chrome + 加载扩展 + 断言）
- [ ] 覆盖：标签渲染、视图切换与折叠持久化、点击激活、功能分类归属
- [ ] 页面报错（pageerror/console error）或断言失败时非零退出