Lume 0.3.0 is a code-navigation and workspace release: TS/JS go-to-definition now follows React component props, destructured bindings, generic calls such as `useState<T>()` and `ComponentProps`, discriminated unions and generic JSX tags; Python navigation adds generics with C3 MRO, union members, async, TypedDict/NamedTuple, Enum and pydantic-style models; and the workspace switcher gains a search field that filters by name, path, branch and workspace roots, matching the branch switcher.

## Downloads

- `Lume-0.3.0-arm64.dmg` — Apple silicon Macs (M1+), macOS 11+. Unsigned: right-click **Open**, or `xattr -dr com.apple.quarantine /Applications/Lume.app`.
- `Lume-0.3.0-x64-setup.exe` — 64-bit Windows 10/11. Unsigned: SmartScreen → **More info** → **Run anyway**.

Already on 0.2.0+? The status bar (or Settings ▸ Privacy) offers the update in the app.

## What changed

- **TS/JS definitions understand real React code:** `forwardRef`/`FC`/`FunctionComponent` props and `ComponentProps*`, destructured parameters and `for...of` bindings, inline type literals, and generic JSX tags like `<Select<Width>>` resolve to the right declaration. Unannotated functions, methods, getters and arrows infer simple return types, while `instanceof`, `typeof`, truthiness and discriminated-union checks narrow member access.
- **Generic calls and unions resolve:** explicit type arguments on calls, classes and hooks such as `useState<T>()`, `useRef<T>()` and `useMemo<T>()` substitute into return types; `Record`/`ReturnType`, union members and package ambient module declarations resolve as well. On the maintained fixture set, definition exact matches are 99.3% (cases) and 99.0% (holdout); hover remains around 44–45%.
- **Python types go deeper:** `Generic`/`Protocol`/PEP 695 type arguments, C3 linearization for inheritance and `super()`, `typing.cast`, `type[T]()` and builtin generic constructors, `Union`/`Optional` member access across branches, multiple simple returns, `async def`/`await`/`async with`/`async for`, cross-file `TypeVar`/`NewType`, and class-based `TypedDict`/`NamedTuple` fields.
- **Python everyday library patterns:** `Enum` members and inheritance, pydantic-style `BaseModel` fields, `Field(...)`, `Optional`/`Literal`, `model_dump()` chains, `classmethod`/`staticmethod`, `Self` preserving subclass types, and bounded cross-file return inference.
- **Workspace switcher search:** a search field above the workspace list, matching the branch switcher, filters by workspace name, path, `.code-workspace` path, branch and root paths. Arrow keys and Enter navigate the filtered list, a no-match message replaces the list, and closing the popover resets the query while existing remove and manage actions stay available.
- **No LSP, no new runtime dependencies:** all language analysis stays in the bundled Rust backend, request-local and bounded, with no startup scans or toolchain requirements.

---

## 中文

0.3.0 是代码导航与工作区体验版本：TS/JS 的定义跳转现在支持 React 组件 props、解构绑定、`useState<T>()`/`ComponentProps` 等泛型调用、可辨识联合与泛型 JSX 标签；Python 导航新增 C3 MRO 泛型继承、union 多分支、async、TypedDict/NamedTuple、Enum 与 pydantic 风格模型；工作区切换器加入与分支切换器一致的搜索框，可按名称、路径、分支和根目录过滤。

## 下载

- `Lume-0.3.0-arm64.dmg` —— Apple 芯片 Mac（M1 及以后），macOS 11 及以上。没有签名：右键 **打开**，或运行 `xattr -dr com.apple.quarantine /Applications/Lume.app`。
- `Lume-0.3.0-x64-setup.exe` —— 64 位 Windows 10/11。没有签名：SmartScreen 里点 **更多信息** → **仍要运行**。

已经在 0.2.0 及以上，直接在应用里（底栏或 设置 → 隐私）点更新即可。

## 本次改动

- **TS/JS 定义跳转更懂真实 React 代码：** `forwardRef`/`FC`/`FunctionComponent` 的 props 与 `ComponentProps*`、解构参数和 `for...of` 绑定、内联类型字面量、`<Select<Width>>` 这类泛型 JSX 标签都能定位到正确声明；无返回注解的函数、方法、getter 和箭头函数可从简单 `return` 推断返回类型，`instanceof`、`typeof`、真值判断和可辨识联合条件会收窄成员访问。
- **泛型调用与联合类型可解析：** 调用、类和 hook 上的显式类型参数（如 `useState<T>()`、`useRef<T>()`、`useMemo<T>()`）会代入返回类型；`Record`/`ReturnType`、union 成员和包内 ambient module 声明也能解析。在维护的评测集上，定义精确命中率为 cases 99.3%、holdout 99.0%；hover 仍约 44–45%。
- **Python 类型分析更深入：** 支持 `Generic`/`Protocol`/PEP 695 类型参数、继承与 `super()` 的 C3 线性化、`typing.cast`、`type[T]()` 与内建泛型构造、`Union`/`Optional` 多分支成员访问、多个简单 return、`async def`/`await`/`async with`/`async for`、跨文件 `TypeVar`/`NewType`，以及类式 `TypedDict`/`NamedTuple` 字段。
- **Python 日常库模式：** 支持 `Enum` 成员与继承、pydantic 风格 `BaseModel` 字段、`Field(...)`、`Optional`/`Literal`、`model_dump()` 链式调用、`classmethod`/`staticmethod`、保留子类类型的 `Self`，以及有界的跨文件返回推断。
- **工作区切换器支持搜索：** 工作区列表上方新增与分支切换器一致的搜索框，可按工作区名称、路径、`.code-workspace` 路径、分支和根目录过滤；上下键与回车在过滤结果中导航，无匹配时显示提示，关闭弹层后自动清空，原有的移除和管理操作保持不变。
- **仍然不使用 LSP，也没有新增运行时依赖：** 所有语言分析都在内置 Rust 后端中按请求有界执行，不增加启动扫描，也不依赖额外工具链。
