Lume 0.2.1 is a polish release: a slimmer status bar and a narrower sidebar, plus a Windows fix list. Everything else is 0.2.1.

## Downloads

- `Lume-0.2.1-arm64.dmg` — Apple silicon Macs (M1+), macOS 11+. Not signed or notarised: first launch needs right-click **Open**, or `xattr -dr com.apple.quarantine /Applications/Lume.app`.
- `Lume-0.2.1-x64-setup.exe` — 64-bit Windows 10/11. Not code-signed: SmartScreen → **More info** → **Run anyway**.

If you already run 0.2.1, the status bar shows a version button when this release is out — no download needed, update from inside the app.

## What changed

- **Status bar is 22px** (was 26px) on every platform, with full-height items. Small text size 20px, large 24px.
- **Sidebar starts at 272px** (was 300px); icons and row heights are unchanged. Drag the divider for anything between 220 and 460px. A width you set before is kept.
- First real-machine pass on Windows: install, custom title bar, file clipboard, `lume` command and file associations all worked. Remaining Windows-only caveats are listed in `docs/RELEASE.md`.

---

## 中文

Lume 0.2.1 只做细节打磨：状态栏变矮、侧栏变窄，外加 Windows 真机测试的结论。其余和 0.2.1 一致。

## 下载

- `Lume-0.2.1-arm64.dmg` —— Apple 芯片（M1 及以后）的 Mac，macOS 11 及以上。没有签名和公证，首次打开需右键 **打开**，或运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。
- `Lume-0.2.1-x64-setup.exe` —— 64 位 Windows 10/11。没有代码签名，SmartScreen 提示时点 **更多信息** → **仍要运行**。

已经装了 0.2.1 的话，新版本发布后状态栏会出现版本按钮，直接在应用内更新即可，不用重新下载。

## 本次改动

- **状态栏高度 26px → 22px**，所有平台一致，项目占满整条高度；小字号模式 20px，大字号 24px。
- **侧栏默认宽度 300px → 272px**，按钮和行高不变。拖分隔线可以在 220–460px 之间调，之前设过的宽度会保留。
- Windows 第一次真机验证：安装、自绘标题栏、系统文件剪贴板、`lume` 命令、文件关联都能用。剩下的 Windows 注意事项写在 `docs/RELEASE.md`。
