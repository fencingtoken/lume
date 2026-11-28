import type { EditorSlice } from "@/store/slices/editor";
import type { ExplorerSlice } from "@/store/slices/explorer";
import type { FsEventsSlice } from "@/store/slices/fsEvents";
import type { GitSlice } from "@/store/slices/git";
import type { LayoutSlice } from "@/store/slices/layout";
import type { PanelsSlice } from "@/store/slices/panels";
import type { ReviewSlice } from "@/store/slices/review";
import type { SessionSlice } from "@/store/slices/session";
import type { SettingsSlice } from "@/store/slices/settings";
import type { TabsSlice } from "@/store/slices/tabs";
import type { WorkspaceSlice } from "@/store/slices/workspace";
import type { WorkspaceGroupSlice } from "@/store/slices/workspaceGroup";

/**
 * Full store shape. Each slice under src/store/slices declares and implements
 * one domain; appStore.ts composes them into a single zustand store.
 */
export interface AppState
  extends SessionSlice,
    WorkspaceSlice,
    WorkspaceGroupSlice,
    TabsSlice,
    EditorSlice,
    LayoutSlice,
    PanelsSlice,
    SettingsSlice,
    GitSlice,
    ReviewSlice,
    ExplorerSlice,
    FsEventsSlice {}
