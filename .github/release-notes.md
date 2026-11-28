## Download

`Lume-<version>-arm64.dmg` is for **Apple silicon Macs (M1 or later) on macOS 11+**.
Intel Macs are not supported.

## First launch

This build is not signed with an Apple Developer ID or notarised, so macOS blocks
the first launch ("cannot verify the developer"). After dragging Lume to
Applications, either:

- right-click **Lume.app** → **Open** → **Open**, or
- run `xattr -dr com.apple.quarantine /Applications/Lume.app`.

Check the download with the `.sha256` file: `shasum -a 256 -c Lume-*.dmg.sha256`
(run it in the folder that holds the DMG).

---

## 下载

`Lume-<版本>-arm64.dmg` 适用于 **Apple 芯片（M1 及以后）的 Mac，macOS 11 及以上**，不支持 Intel 芯片的 Mac。

## 首次打开

这个版本没有用 Apple 开发者证书签名，也没有公证，首次打开会被 macOS 拦下（提示"无法验证开发者"）。把 Lume 拖进"应用程序"后，任选一种：

- 右键 **Lume.app** → **打开** → **打开**；
- 或在终端运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。

