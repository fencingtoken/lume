## Download

- `Lume-<version>-arm64.dmg` is for **Apple silicon Macs (M1 or later) on macOS 11+**.
  Intel Macs are not supported.
- `Lume-<version>-x64-setup.exe` is an **untested preview for 64-bit Windows 10/11**. It was
  only built and packaged on GitHub Actions; nobody has run it on a real Windows machine yet.
  It has no system file clipboard, no `lume` command and no file associations.

## First launch

### macOS

This build is not signed with an Apple Developer ID or notarised, so macOS blocks
the first launch ("cannot verify the developer"). After dragging Lume to
Applications, either:

- right-click **Lume.app** → **Open** → **Open**, or
- run `xattr -dr com.apple.quarantine /Applications/Lume.app`.

Check the download with the `.sha256` file: `shasum -a 256 -c Lume-*.dmg.sha256`
(run it in the folder that holds the DMG).

### Windows

The installer is not code-signed, so SmartScreen shows "Windows protected your PC".
Click **More info** → **Run anyway**. The installer downloads the WebView2 runtime if it
is missing.

Check the download in PowerShell: `Get-FileHash .\Lume-<version>-x64-setup.exe -Algorithm SHA256`
and compare it with the first field of the `.sha256` file.

---

## 下载

- `Lume-<版本>-arm64.dmg` 适用于 **Apple 芯片（M1 及以后）的 Mac，macOS 11 及以上**，不支持 Intel 芯片的 Mac。
- `Lume-<版本>-x64-setup.exe` 是 **64 位 Windows 10/11 的预览版，未经测试**：只在 GitHub Actions 上编译和打包过，还没有人在真机上运行过。它没有系统文件剪贴板、`lume` 命令和文件关联。

## 首次打开

### macOS

这个版本没有用 Apple 开发者证书签名，也没有公证，首次打开会被 macOS 拦下（提示"无法验证开发者"）。把 Lume 拖进"应用程序"后，任选一种：

- 右键 **Lume.app** → **打开** → **打开**；
- 或在终端运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。

### Windows

安装包没有代码签名，SmartScreen 会提示"Windows 已保护你的电脑"。点 **更多信息** → **仍要运行**。缺少 WebView2 运行时的话，安装程序会自动下载。

校验下载：在 PowerShell 运行 `Get-FileHash .\Lume-<版本>-x64-setup.exe -Algorithm SHA256`，和 `.sha256` 文件的第一段比对。
