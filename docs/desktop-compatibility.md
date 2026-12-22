# Desktop compatibility and verification

- **Linux:** the bundle uses an ASCII package name while keeping the Chinese window title and the existing data identifier. Browsers are discovered through executable commands (including standard Snap paths) or installed Flatpak applications. The system's default handlers are selected with GIO, with an XDG fallback. A window-manager Close minimizes the app so a desktop without a tray still has a way to reopen it; **退出并停止采集** in Settings exits explicitly. Login launch uses the XDG autostart directory and prefers the original AppImage path over its mounted executable.
- **Windows:** specific browsers are found via App Paths, common per-user/system installation directories, or PATH. Default URLs and directories are passed to Windows Shell, without constructing a shell command.
- **macOS:** specific browsers are launched through their installed app bundles; default URLs and directories use the system opener.

Archived pages only accept HTTP(S). The setup guide accepts an exact built-in extension-management URL for the selected browser. All launches report that the request was accepted, not that the browser loaded the page successfully.

## Native Linux verification

Debian 13 x86_64, GTK 3 / WebKitGTK 4.1, X11 desktop with Openbox, Firefox ESR and Thunar. Tests used a fresh profile and a temporary SQLite directory with spaces and non-ASCII characters.

1. Build with Node 24, Rust 1.94+ and the Tauri 2 system prerequisites. Run `npm test`, `npm run build`, and `cargo test --locked --manifest-path src-tauri/Cargo.toml`.
2. Build the extension variants in `extension/` with `npm run build:{chrome,edge,firefox}` (run each target separately). With a dedicated Firefox profile and a fresh `VT_DATA_DIR`, open the guide and launch Firefox's extension manager, then temporarily load the manifest. To exercise the local-build directory button, set `VT_EXT_REPO` to the extension checkout before building the frontend. A production build uses a download link instead.
3. Connect the extension, open two locally served HTTP fixtures, and check the live list. Suspend an inactive tab and activate it again. Select Firefox and the real one-minute idle interval; confirm the old background tab closes and appears once in the archive log while the active tab stays open. Reopen the archived URL (including query parameters) in Firefox. Restart the native app and confirm the extension reconnects and SQLite retains the archive.
4. Open the build and data directories in the system file manager. Confirm the production download action hands the URL to the system browser. Close the window on a desktop without a tray and restore it; explicit quit should stop the bridge listener. Toggle login launch with an absolute custom `XDG_CONFIG_HOME` and verify the desktop entry appears and is removed.

5. Validate the built Debian package with `dpkg-deb --info`. A bundler success message alone is insufficient: the previous bundle used a non-ASCII `Package` field and dpkg rejected it.

The existing automated suites cover archive and browser bridge invariants, but are not evidence that every OS and window manager behaves identically. Chromium runtime verification was blocked by the host's process-singleton socket restriction; the Chromium and Edge packages and Firefox extension built successfully. The Windows launcher module type-checked for a Windows target; Windows and macOS were not run. Signed updater installation and a full desktop login cycle are separate release tests.
