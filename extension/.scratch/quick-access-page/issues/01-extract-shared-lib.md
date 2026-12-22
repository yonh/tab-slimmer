# 01 — 抽取共享 lib 模块

**What to build:** 把目前 sidepanel 与 background 各自重复定义的类型与工具（TabSnapshot/HostStats 类型、favicon 兜底、escapeHtml/fmtMs 格式化、CSS 变量设计系统）收敛到一处共享模块，sidepanel 与 options 改从该模块引用。行为与重构前完全一致，只是为快捷访问页提供可复用的地基。

**Blocked by:** None — 可以立即开始

**Status:** ready-for-agent

- [ ] sidepanel 与 options 重构后行为与之前一致（无视觉/功能回归）
- [ ] CSS 变量设计系统独立成可被新页面导入的共享样式
- [ ] `npm run compile` 通过，无类型错误