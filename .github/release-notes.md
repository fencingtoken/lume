Lume 0.2.0 ships a Windows build for the first time, and both platforms can now update themselves in the app.

## Download

- `Lume-<version>-arm64.dmg` — **Apple silicon Macs (M1 or later), macOS 11+**. Intel Macs are not supported.
- `Lume-<version>-x64-setup.exe` — **64-bit Windows 10/11**. First Windows release: it is built, tested and packaged on GitHub Actions, and the installer is verified there (file associations, `lume` command on PATH, launch), but **nobody has run it on a real Windows machine yet**. See "Not verified" below.

## First launch

### macOS

This build is not signed with an Apple Developer ID or notarised, so macOS blocks the first
launch ("cannot verify the developer"). After dragging Lume to Applications, either:

- right-click **Lume.app** → **Open** → **Open**, or
- run `xattr -dr com.apple.quarantine /Applications/Lume.app`.

Check the download: `shasum -a 256 -c Lume-*.dmg.sha256` (in the folder that holds the DMG).

### Windows

The installer is not code-signed, so SmartScreen shows "Windows protected your PC".
Click **More info** → **Run anyway**. The installer downloads the WebView2 runtime if it is missing.
It registers file associations, installs the `lume` command into your user PATH, and adds
uninstall entries.

Check the download in PowerShell: `Get-FileHash .\Lume-<version>-x64-setup.exe -Algorithm SHA256`.

## Updating

From 0.2.0 on, Lume checks GitHub for new versions at launch, every six hours and after wake.
A version number with a dot appears in the status bar; click it to read the release notes and
update from inside the app. Nothing downloads until you press the button. You can turn the
automatic check off in Settings → Privacy. **0.1.0 cannot update itself** — upgrade it by hand once.

## Not verified on a real Windows machine

These are implemented and covered by unit tests or CI checks, but need one pass on real hardware:

1. Install: SmartScreen bypass, install path, Start menu, new terminal shows `lume --version` and
   PATH contains `<install>\bin`.
2. Title bar: drag, double-click maximise/restore, edge snapping, minimise, close with and without
   unsaved edits, resizing from all four edges, `Alt+Space`.
3. Clipboard: Explorer → file tree paste (nested, name clash, folder into itself, `.git` refusal),
   Lume → Explorer paste, screenshot into Markdown, text stays a non-paste, clipboard lock toast.
4. `lume`: `lume .`, paths with spaces, several paths, `lume -- -dashed.md`, bad path,
   running app + second `lume <path>` focuses the open window.
5. Associations: double-click `.md/.txt/.png/.pdf`, "Open with", uninstall removes them and PATH.
6. The usual install-form pass in `docs/RELEASE.md` §2.

Known gaps on Windows: folders cannot be associated (Windows has no folder handler), there is no
"About Lume" dialog, and some menu-only shortcuts with no JS binding need the command palette.

---

# 中文

Lume 0.2.0 第一次发布 Windows 版，两个平台都可以在应用内更新。

## 下载

- `Lume-<版本>-arm64.dmg` —— **Apple 芯片（M1 及以后）的 Mac，macOS 11 及以上**，不支持 Intel 芯片。
- `Lume-<版本>-x64-setup.exe` —— **64 位 Windows 10/11**。这是第一个 Windows 版本：编译、测试、打包都在 GitHub Actions 上完成，安装包也在 CI 上验证过（文件关联、`lume` 命令进 PATH、能启动），但**还没有人在真机上运行过**。见下方"未在真机验证"。

## 首次打开

### macOS

没有用 Apple 开发者证书签名，也没有公证，首次打开会被 macOS 拦下（"无法验证开发者"）。把 Lume 拖进"应用程序"后，任选一种：

- 右键 **Lume.app** → **打开** → **打开**；
- 或运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。

校验：`shasum -a 256 -c Lume-*.dmg.sha256`。

### Windows

安装包没有代码签名，SmartScreen 会提示"Windows 已保护你的电脑"，点 **更多信息** → **仍要运行**。缺少 WebView2 运行时会自动下载安装。安装程序会注册文件关联、把 `lume` 命令装进你的用户 PATH，并写卸载项。

校验：在 PowerShell 运行 `Get-FileHash .\Lume-<版本>-x64-setup.exe -Algorithm SHA256`。

## 更新

从 0.2.0 起，Lume 会在启动时、每 6 小时以及电脑唤醒后检查 GitHub 上的新版本。状态栏的版本号旁会出现一个小圆点，点开可以看到更新说明并在应用内更新。**不点按钮不会下载任何东西。** 自动检查可以在设置 → 隐私里关掉。**0.1.0 不能自动更新**，需要手动升级一次。

## 未在真机验证

以下功能已实现并有单测或 CI 检查，但仍需在真机上过一遍：

1. 安装：SmartScreen 放行、安装路径、开始菜单、新开终端里 `lume --version` 和 PATH 包含 `<install>\bin`。
2. 标题栏：拖动、双击最大化/还原、贴边、最小化、关闭（有/无未保存修改）、四边缩放、`Alt+Space`。
3. 剪贴板：资源管理器 → 文件树粘贴（嵌套、重名、文件夹粘自己、`.git` 拒绝）、Lume → 资源管理器、截图粘进 Markdown、外部文本不应可粘贴、剪贴板被占用时的提示。
4. `lume`：`lume .`、带空格路径、多路径、`lume -- -dashed.md`、不存在的路径、运行中再执行 `lume <路径>` 应聚焦已有窗口。
5. 关联：双击 `.md/.txt/.png/.pdf`、右键"打开方式"、卸载后关联和 PATH 被清理。
6. `docs/RELEASE.md` 第 2 节那份安装版验收清单。

Windows 上已知的差异：文件夹无法关联（Windows 没有文件夹处理器）、没有"关于 Lume"对话框、个别只有原生菜单才有的组合键需要用命令面板。

## 本次更新

- **Windows 版**：文件关联（93 个扩展名）、`lume` 命令、系统文件剪贴板、自绘标题栏、单实例。
- **应用内更新**：状态栏版本按钮、浮层、下载进度、跳过版本、自动/手动检查。
- **macOS**：无变化（回归测试全部通过）。
