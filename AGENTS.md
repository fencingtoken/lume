# AGENTS.md — 多智能体/团队协作测试守则

> 本文件是多智能体/团队协作时的工作守则；单人开发可以宽松执行。

目标：e2e 分三档按需使用。成员默认只跑与自己改动直接相关的 fast suite；全量 e2e 只有 lead 在两个固定时机跑。

## e2e 三档（`LUME_E2E_TIER`）

完整表格、筛选规则和实现见 `tests/e2e/README.md` 的 Tiers 一节与 `tests/e2e/run-all.mjs` 的 `TIERS` / `FAST_FILTERS`：

| 档位 | 用途 | 页面来源 | 动效 / mock 延迟 | 页面复用 | suite 范围 | 用时量级 |
| --- | --- | --- | --- | --- | --- | --- |
| `fast` | 日常开发、成员自测（团队默认档） | `dist-e2e` 静态构建 | 1 ms / random 0–5 ms | opt-in | 仅 `FAST_FILTERS`：7 个脚本、134 步（9 个过滤项，脚本名精确匹配；`e2e-edit` 不再连带 `e2e-editor-habits`） | 约 20–45 秒 |
| `full` | 提交前 / 合并前（lead 执行） | 同上 | 同上 | opt-in | 全部 37 个脚本（合并脚本内共 42 个具名 suite，约 68 个 suite 级用例） | 约 2–4 分钟 |
| `release` | 打包前（lead 执行） | vite dev server | 真实 `--motion-*` / 固定 25 ms | 关闭（每 suite 新页面） | 全部 37 个脚本 | 约 5–8 分钟/浏览器 |

- 用时以本机实测和已有日志为准：fast 在 `--jobs 4` 下实测 wall 17.8 s（7 个脚本 134 步，load 11.4→12.2）；修正过滤前是 8 个脚本 163 步、wall 44.9 s（`e2e-edit` 子串误命中 `e2e-editor-habits`）；full 在 Chromium `--jobs 6` 下 wall 147–191 s（高负载时可到 ~5 分钟），默认 `--jobs 4` 约 3–4 分钟；release 需 Chromium + WebKit 各一次，合计预算 10 分钟以上（WebKit 明显更慢）。
- 默认 jobs：fast / full 为 4，release 为 3。`--jobs 6` 只用于 lead 的加压验证，不是日常参数。
- **注意**：`run-all.mjs` 不带 `LUME_E2E_TIER` 时默认是 `full`。日常命令必须显式写 `LUME_E2E_TIER=fast`；裸跑 `node tests/e2e/run-all.mjs` 或 `pnpm test:e2e:all` 就是全量，成员禁止。

## 硬规则

1. **成员（非 lead）只跑与改动直接相关的 1–3 个 suite**，用名字过滤，默认 fast：
   ```bash
   LUME_E2E_TIER=fast node tests/e2e/run-all.mjs e2e-git-read --grep commit-tree
   LUME_E2E_TIER=fast LUME_E2E_GREP=commit-tree node tests/e2e/e2e-git-read.mjs
   ```
   不许顺带跑无关 suite；确实要覆盖更多，说明改动跨模块，按第 2 条报 lead。
2. **成员不得运行全量 e2e**：不带过滤的 `run-all.mjs`、`pnpm test:e2e:all`、把全部 suite 都选中，都算全量。需要验证别人的改动或跨模块影响时，先在任务/消息里报给 lead，由 lead 决定跑不跑 full；不要自己跑。
3. **全量 e2e 只有两个时机**：
   - lead 在合并/提交前跑一次 `LUME_E2E_TIER=full`（Chromium）；
   - 打包前跑一次 `LUME_E2E_TIER=release`，Chromium + WebKit 各一遍。
   其他任何时候（包括“顺手验证一下”“我改了很多”）都不跑。
4. **跑 e2e 前必须先过静态检查与单测**：
   ```bash
   pnpm -s exec tsc --noEmit
   pnpm -s run check:structure
   pnpm run test:unit
   ```
   静态能发现的错误不许用 e2e 找；三条全绿再起浏览器。
5. **同机最多同时跑 1 组 e2e**。起跑前用 `uptime` 和 `pgrep -fl 'run-all.mjs'` 确认没人跑；有人跑就等它结束，不要起第二组（单脚本也算一组），拿不准就在任务里问 lead 协调排队。性能/时序测量（`e2e-md-live`、motion 预算）必须在 load average 低于 CPU 核数、且无其它 e2e 时跑。
6. **测试改造优先“等确定状态”**：用 `until()` / `quiet()` / `animationsDone()` / `gotoApp()` / `persisted()` 等 harness 等待；禁止用 `sleep`、固定等待或“重试”掩盖 flake。`waitForTimeout` 仅用于 absence 检查、debounce 或正在测的动画，并注释说明是哪一种。

## 成本对照（为什么不能天天跑全量）

| 档位 | 平均墙钟 | 典型失败原因（多半是假失败） | 对他人的影响 |
| --- | --- | --- | --- |
| fast | 约 20–45 秒 / 次（本机实测 17.8 s / 7 脚本 134 步） | 并发 e2e 时 readiness 或短超时；很少 | 可忽略 |
| full | 2–4 分钟 / 次 | load 高于核数时的时序、动画、等待超时；复用页面串状态；同机另一组 e2e 抢 CPU | 占 4–6 个渲染进程和一个共享浏览器，拖慢同机所有人的 fast，并制造别人的 flake |
| release | 5–8 分钟/浏览器，双浏览器 10 分钟以上 | dev server 冷启动、真实动效加 25 ms 延迟下的超时、WebKit 特有抖动 | 最重：独占机器、共享缓存和 dev server，期间别人拿不到可信测量 |

一次“顺手全量”≈ 同机别人十几次 fast 的机器时间；它造成的假失败还要再重跑一次来排除，成本翻倍。结论：不是不能跑全量，是全量只在第 3 条的两个时机跑。

## 什么时候必须升级档位

- 改动涉及动画/时序（motion、transition、crossfade、glide、outline 动画）、剪贴板（系统 clipboard、复制粘贴）、拖放（nativeDrop、文件拖放）、WebKit 特有行为、页面复用/跨 suite 状态：用 full；打包前用 release（Chromium + WebKit）。
- 只改文案、样式、颜色、静态布局值：fast 足够，不要升 full。
- 涉及 IPC / mock / 持久化的跨模块行为但范围不确定：先 fast 跑 1–3 个相关 suite，把怀疑的跨模块影响报给 lead，由 lead 决定是否 full。
- 升档时在汇报里写清“为什么必须升档、覆盖了哪些 suite”。

## 隐私：截图、路径与样例数据

仓库是公开的。提交到仓库的任何内容都不能带出本机或公司信息：

- 截图（`docs/screenshots/`、`.screenshots/`、PR/Issue 附图）只用浏览器 mock 场景（`pnpm dev`、e2e harness）生成，路径应显示为 `/Users/demo/...` 一类的演示数据；不要用真实仓库或真实 App 窗口截图。
- 代码、测试、文档和提交说明里不写真实的用户目录、公司名、内部项目名或内网地址；样例路径用 `~/Project/acme/...`、`/Users/me/...` 等中性写法。
- 提交前对改动跑一次 `git diff --cached` 自查；拿不准的图片或数据先问 lead。

## 提交与汇报

汇报必须包含，缺一项视为没跑：

- 跑了哪些 suite（脚本名 + suite 名）和哪一档（`LUME_E2E_TIER`）；
- `--jobs` 值和当时的 load average（贴 `uptime` 一行）；
- 没跑的档位/套件及原因（例如“full 未跑，等 lead 合并前统一跑”）；
- 失败归类：功能失败 / 负载或环境导致（附 load），以及是否已改成确定状态等待。

## 细节来源

档位实现、`FAST_FILTERS`、等待工具与 suite 写法见 `tests/e2e/README.md`；打包 App 的人工验收见 `docs/QA.md`。本文件只写协作规则，不重复维护细节。
