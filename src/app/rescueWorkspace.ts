import { createContext, useContext, useLayoutEffect } from "react";
import type { RefObject } from "react";
import { setDiagnosticTab } from "../core/diagnostics";
import type { WorkspaceState } from "../core/workspace";

export type RescueSource = { workspace: RefObject<WorkspaceState>; committed: WorkspaceState };
export const RescueContext = createContext<RefObject<RescueSource | null> | null>(null);

export function useRescueWorkspace(workspace: RefObject<WorkspaceState>, state: WorkspaceState) {
  const source = useContext(RescueContext);
  useLayoutEffect(() => {
    // updateWorkspace publishes to the ref before rendering. Keep the previous successful
    // commit too, in case a new document cannot be rendered or encoded. No pixel copies.
    if (source) source.current = { workspace, committed: state };
    setDiagnosticTab(state.activeTabId);
  }, [source, workspace, state]);
}
