import { invoke } from "@tauri-apps/api/core";
import { recordDiagnostic } from "./diagnostics";

export type AgentPhase = "queued" | "confirming" | "executing" | "archiving" | "reviewing" | "committing";

/** Phase telemetry never grants a write. The native claim is authoritative. */
export function agentPhase(requestId: string, stage: AgentPhase, tabId?: string): void {
  // All other phases are already stamped at the corresponding native call.
  // Avoid a parallel IPC request at every transition for every stroke.
  if (stage !== "confirming" && stage !== "reviewing") return;
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  void invoke("agent_phase", { requestId, stage, tabId }).catch(error => recordDiagnostic("agent.phase", error, tabId));
}

export type AgentTiming = {
  tabId: string | null;
  source: string;
  phase: AgentPhase;
  elapsedMs: number;
  phasesUs: Partial<Record<AgentPhase, number>>;
  endedAtMs?: number;
  result?: string;
};

export type AgentDiagnostics = {
  tabs: { tabId: string; inFlight: number }[];
  active: AgentTiming[];
  recent: AgentTiming[];
  peak: number;
  busy: number;
};

export const agentDiagnostics = (): Promise<AgentDiagnostics> => invoke("agent_diagnostics");
export const exportAgentDiagnostics = (path: string): Promise<void> => invoke("export_agent_diagnostics", { path });

export type AgentOperationStatus = {
  state: string; terminal: boolean; tabId?: string; streamId?: string | null;
  nextSeq?: number | null; acceptedSeq?: number; opCount?: number; code?: string;
  changed?: boolean; revision?: number; autosave?: { kind: string; recoveryId?: string };
};

export const agentOperationStatus = (operationId: string): Promise<AgentOperationStatus> =>
  invoke("agent_operation_status", { operationId });
