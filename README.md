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
