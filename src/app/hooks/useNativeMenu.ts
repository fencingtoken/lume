import { useEffect } from "react";
import { useAppStore } from "@/store/appStore";
import { isTauri } from "@/lib/platform";
import { zoomInterface } from "@/app/hooks/useUiZoom";
import { runCliCommand } from "@/features/command/commands";
import { goBack, goForward } from "@/features/navigation/navigation";

/** Routes native macOS menu commands (and the browser mock's) to the store. */
export function useNativeMenu(): void {
  useEffect(() => {
    const handleMenu = (payload: string) => {
      const state = useAppStore.getState();
      switch (payload) {
        case "open-file":
          void state.openFileInteractive();
          break;
        case "open-workspace-file":
          void state.openWorkspaceFileInteractive();
          break;
        case "open-folder":
          void state.addWorkspaceInteractive();
          break;
        case "open-folder-as-workspace":
          void state.openFolderAsWorkspaceInteractive();
          break;
        case "refresh":
          state.refreshWorkspace();
          break;
        case "save":
          // The focused split pane owns the save command.
          state.requestSaveFocused();
          break;
        case "save-all":
          state.requestSaveAll();
          break;
        case "undo":
        case "redo": {
          const active = document.activeElement;
          if (active instanceof HTMLElement && active.closest(".cm-editor")) {
            window.dispatchEvent(
              new CustomEvent("lume:editor-command", { detail: payload }),
            );
          } else {
            // Native inputs/textareas still use WebKit's undo manager.
            document.execCommand(payload);
          }
          break;
        }
        case "find":
          window.dispatchEvent(new CustomEvent("lume:find"));
          break;
        case "reopen-closed-tab":
          void state.reopenClosedTab();
          break;
        case "toggle-terminal":
          state.toggleTerminal();
          break;
        case "go-back":
          goBack();
          break;
        case "go-forward":
          goForward();
          break;
        case "toggle-sidebar":
          state.toggleSidebar();
          break;
        case "toggle-outline":
          state.toggleOutline();
          break;
        case "shortcuts":
          state.setShortcutsOpen(true);
          break;
        // Menu clicks always zoom the interface, whatever has focus.
        case "zoom-in":
          zoomInterface("in");
          break;
        case "zoom-out":
          zoomInterface("out");
          break;
        case "zoom-reset":
          zoomInterface("reset");
          break;
        case "cli-install":
          void runCliCommand("install");
          break;
        case "cli-uninstall":
          void runCliCommand("uninstall");
          break;
        default:
          break;
      }
    };
    // The browser mock has no native menu; Playwright drives the same handler
    // through a CustomEvent so menu wiring is covered outside the desktop build.
    const onMockMenu = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail === "string") handleMenu(detail);
    };
    window.addEventListener("lume:menu", onMockMenu as EventListener);
    if (!isTauri) {
      return () => window.removeEventListener("lume:menu", onMockMenu as EventListener);
    }
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        const stop = await listen<string>("lume://menu", (event) => handleMenu(event.payload));
        if (disposed) stop();
        else unlisten = stop;
      } catch {
        // Native menu events are an enhancement; JS shortcuts still work.
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("lume:menu", onMockMenu as EventListener);
    };
  }, []);
}
