# TabSlimmer

TabSlimmer archives browser history locally and safely closes idle background tabs after their browsing records are saved.

## Download

Download the current desktop installer from [GitHub Releases](https://github.com/yonh/tab-slimmer/releases/latest). The app checks for a newer signed release at startup. When one is available, choose **Update** in the title bar to install it and restart.

The companion extension ZIPs for Chrome/Chromium, Edge, and Firefox are included in the same [TabSlimmer GitHub Release](https://github.com/yonh/tab-slimmer/releases/latest).

Chromium browsers do not install updates silently from GitHub Releases. Chrome supports automatic extension updates through Chrome Web Store or managed enterprise policies; unpacked extensions must be updated by loading the new build. Firefox requires a Mozilla-signed package for normal installation and updates. The published Firefox ZIP is intended for temporary development loading.

## Develop

Requirements: Node.js 24 and Rust 1.94 or later. On Linux, also install the [Tauri 2 system dependencies](https://v2.tauri.app/start/prerequisites/#linux). See [desktop compatibility and native QA](docs/desktop-compatibility.md) for browser setup and platform differences.

```sh
npm ci
npx tauri dev
```

To load a local extension build from a sibling checkout, set `VT_EXT_REPO` to that repository path before starting TabSlimmer. The production app instead links to the extension’s GitHub Releases page.

## Releases

Push a `v*` tag matching `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json` versions. GitHub Actions builds macOS Apple Silicon and Intel, Windows, and Linux installers, signs updater bundles, and publishes `latest.json` with the Release. The repository secret `TAURI_SIGNING_PRIVATE_KEY` must contain the private key paired with the public key in `tauri.conf.json`.

The signing key is required for every future desktop update. Keep a secure backup of the private key outside GitHub; losing it prevents updates from being signed for existing installations.

### 顶部标签自动化

- **关闭自动化**：同时关闭两条规则，不关闭标签，也不清除授权或时长。
- **自动休眠**：浏览器卸载已闲置的后台网页，保留标签。再次点开时浏览器会重载页面。
- **自动归档**：确认网页已经在浏览存档中，再关闭标签。可以从存档重新打开。
- 两项独立启停、分别设置闲置时间，共用浏览器授权、站点白名单和暂停。两项同时开时，把休眠设得更早即可先休眠再归档；若归档先到期（或同一轮已经同时到期），直接归档。
- 自动休眠需要与桌面端配套的新扩展和浏览器的 `tabs.discard` 支持；旧扩展不会将休眠命令退化为关闭。自动操作会跳过活动、固定、已保持、正在外放、白名单、隐私排除等受保护标签。
- 首次启动新版本会升级存档库并留下迁移前备份。如需回退到旧版，用旧版可读的迁移前备份，不要覆盖更新后的数据库。
