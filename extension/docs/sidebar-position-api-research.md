# 浏览器扩展侧边栏位置 API 核验

核验日期：2026-08-20

## 结论

Firefox 和 Chrome 都允许用户把原生侧边栏放在左侧或右侧，但普通 WebExtension 目前都不能程序化修改这个全局位置。Chrome 140+ 只提供只读的 `sidePanel.getLayout()`；Firefox `sidebarAction` 连读取位置的 API 也没有。

## Firefox

- [`browser.sidebarAction`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/sidebarAction) 的完整方法是 `close/getPanel/getTitle/isOpen/open/setIcon/setPanel/setTitle/toggle`，没有位置方法。原总结的方法清单漏了 `setIcon`，但不影响结论。
- Firefox 源码确实存在内部偏好 [`sidebar.position_start`](https://searchfox.org/firefox-main/search?q=sidebar.position_start&path=)。这是逻辑方向的 start/end；LTR 环境下 `false` 对应右侧，不应无条件简化成所有语言下的“true=左/false=右”。
- WebExtension 不能任意读写 Firefox prefs。[`browserSettings`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/browserSettings) 只暴露列明的设置，其中没有侧边栏位置。
- Firefox 136+ 的当前用户操作路径是：打开侧边栏 → 点击侧栏底部齿轮打开 Customize sidebar → 将侧边栏移到右侧。官方帮助说明可在这里选择 left/right：[Use the sidebar to access tools and vertical tabs](https://support.mozilla.org/en-US/kb/use-sidebar-access-tools-and-vertical-tabs)。当前界面不宜写成“顶部齿轮 → 位置 → End”。
- Mozilla Add-ons 员工对不允许扩展改位置的解释是：侧边栏是浏览器级 UI，位置变更应保持可预期性并由用户选择。但原文明确标注这是个人意见，因此更适合称为 UX/产品边界，不宜包装成 Mozilla 正式的“安全设计”结论：[Mozilla Discourse](https://discourse.mozilla.org/t/can-a-click-event-be-used-to-open-the-sidebar/135046?page=2)。

## Chrome 与 WECG

- Chrome 官方 [`chrome.sidePanel`](https://developer.chrome.com/docs/extensions/reference/api/sidePanel) 文档显示，`getLayout()` 自 Chrome 140 起可返回 `left/right`，方法列表中没有 `setLayout()`。
- Chrome 用户可在 Settings → Appearance → Side panel 选择左右位置：[Manage Chrome side panel](https://support.google.com/chrome/answer/13156494)。
- WECG 尚未形成统一的 sidebar 标准。[统一 sidebar API 提案 #128](https://github.com/w3c/webextensions/issues/128) 和[位置查询议题 #833](https://github.com/w3c/webextensions/issues/833) 仍为 Open。更准确的说法是“Chrome 已单独实现只读 `getLayout()`”，而不是“WECG 标准已新增位置读取”。

## 可行方案

1. 使用原生侧边栏：仅能检测（Chrome 140+）或给出浏览器内手动操作指引（Firefox/Chrome）。
2. 如果必须由扩展独立控制右侧位置，可改为 content script 在网页内注入 fixed/overlay UI。它不是浏览器原生侧边栏，会受主机权限、Firefox/Chrome 内部页、页面布局与样式冲突等限制。
3. `userChrome.css`/AutoConfig 等方案属于用户或管理员对 Firefox 的本地定制，不是可通过普通 AMO WebExtension 交付的解决方案。
