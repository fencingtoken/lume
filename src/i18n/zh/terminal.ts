import type { en } from "../en/terminal";

export const zh: Record<keyof typeof en, string> = {
  "terminal.title": "终端",
  "terminal.toggle": "打开终端",
  "terminal.new": "新建终端",
  "terminal.close": "关闭终端",
  "terminal.restart": "重启 Shell",
  "terminal.clear": "清屏",
  "terminal.loading": "正在启动 Shell…",
  "terminal.error": "无法启动终端",
  "terminal.desktopOnly": "终端仅在桌面应用中可用",
  "terminal.desktopOnlyHint": "浏览器预览使用 Mock 后端，没有 PTY。",
  "terminal.shell": "Shell",
  "terminal.cwd": "工作目录",
  "terminal.exit": "进程已退出",
  "terminal.exitCode": "退出码 {code}",
  "terminal.resizeHint": "拖动调整高度",
  "terminal.starting": "启动中…",
  "terminal.session": "会话 {n}",
};
