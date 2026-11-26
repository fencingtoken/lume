import { useEffect, useState } from "react";
import { useAppStore } from "@/store/appStore";
import { isTauri } from "@/lib/platform";
import { api } from "@/lib/ipc";
import { MOTION, waitForAnimations } from "@/lib/motion";
import type { Language } from "@/types";

interface ShellChromeOptions {
  sidebarWidthSetting: number;
  terminalHeightSetting: number;
  reduceMotionSetting: boolean;
  sidebarOpen: boolean;
  terminalOpen: boolean;
  language: Language;
  hydrated: boolean;
}

/**
 * Shell state that follows settings and the store: panel sizes, the narrow
 * viewport flag, sidebar/terminal mount state and the document root attributes.
 */
export function useShellChrome({
  sidebarWidthSetting,
  terminalHeightSetting,
  reduceMotionSetting,
  sidebarOpen,
  terminalOpen,
  language,
  hydrated,
}: ShellChromeOptions) {
  const [sidebarWidth, setSidebarWidth] = useState(288);
  // After the width transition finishes, remove the closed rail from layout
  // entirely so no child can leave a blank column behind.
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState(260);
  // At narrow widths the outline is hidden while split so both viewers keep a
  // usable measure (the reader can close the split or resize the window).
  const [narrowViewport, setNarrowViewport] = useState(
    () => typeof window !== "undefined" && window.innerWidth < 1100,
  );
  // Once opened, the terminal surface stays mounted (hidden) so live PTY
  // sessions survive closing the drawer; only per-tab close kills a shell.
  const [terminalEverOpened, setTerminalEverOpened] = useState(terminalOpen);

  useEffect(() => {
    setSidebarWidth(sidebarWidthSetting);
  }, [sidebarWidthSetting]);

  useEffect(() => {
    document.documentElement.dataset.reduceMotion = reduceMotionSetting ? "true" : "false";
  }, [reduceMotionSetting]);

  useEffect(() => {
    setTerminalHeight(terminalHeightSetting);
  }, [terminalHeightSetting]);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 1099px)");
    const update = () => setNarrowViewport(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (sidebarOpen) {
      setSidebarHidden(false);
      return;
    }
    // Hide (display: none) once the closing width transition has finished;
    // the store already says closed, this only drops the collapsed box.
    const sidebar = document.querySelector(".app-sidebar");
    if (!sidebar) {
      setSidebarHidden(true);
      return;
    }
    const controller = new AbortController();
    void waitForAnimations(sidebar, { timeoutMs: MOTION.base, signal: controller.signal }).then((result) => {
      if (result !== "aborted") setSidebarHidden(true);
    });
    return () => controller.abort();
  }, [sidebarOpen]);

  // The material opacity is a pure CSS variable: follow the store directly so a
  // drag on the Settings slider never re-renders the shell.
  useEffect(() => {
    const apply = (value: number) =>
      document.documentElement.style.setProperty("--material-alpha", String(value));
    apply(useAppStore.getState().settings.materialOpacity);
    return useAppStore.subscribe((state, previous) => {
      if (state.settings.materialOpacity !== previous.settings.materialOpacity) {
        apply(state.settings.materialOpacity);
      }
    });
  }, []);

  useEffect(() => {
    if (terminalOpen) setTerminalEverOpened(true);
  }, [terminalOpen]);

  useEffect(() => {
    document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
    // The native macOS menu is rebuilt in the selected UI language.
    if (isTauri && hydrated) {
      void api.setAppLanguage(language).catch(() => undefined);
    }
  }, [language, hydrated]);

  return {
    sidebarWidth,
    setSidebarWidth,
    sidebarHidden,
    terminalHeight,
    setTerminalHeight,
    narrowViewport,
    terminalEverOpened,
  };
}
