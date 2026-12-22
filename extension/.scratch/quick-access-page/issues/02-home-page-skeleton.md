# 02 — 快捷访问页骨架（newtab 入口）

**What to build:** 打开浏览器新标签页后直接看到快捷访问页（而非默认页面）。页面订阅 background 的状态广播并支持 get-state 拉取，顶部显示「全部 / 窗口 N」筛选 chips；在没有任何标签时显示引导文案。

**Blocked by:** 01（共享模块）

**Status:** ready-for-agent

- [ ] 打开新标签页显示快捷访问页（WXT 自动配置 chrome_url_overrides.newtab）
- [ ] 页面实时反映 background 广播的标签状态（标签增删/激活自动更新）
- [ ] 顶部「全部/各窗口」chips 可切换，切换后只显示所选窗口的标签
- [ ] 没有任何标签时显示引导文案