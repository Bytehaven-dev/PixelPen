import type { RecoverySnapshot } from "./bridge";
import type { StreamDrawing } from "./agentDrawing";
import type { AgentOperationStatus } from "./agentRuntime";
import type { PixelDocument } from "./types";
import { pointCopy } from "./restorePoints";
import { recordDiagnostic } from "./diagnostics";
import { toAppError, type AppError, type Result } from "./errors";

// Local, advisory history only. Neither a grant, the selection, a path nor
// any stream identifier may travel from an archive into the next session.
export type AgentDraftRecord = {
  docId: string;
  sourceTabId: string;
  baseRevision: number;
  acceptedSeq: number;
  opCount: number;
  operationId?: string;
  fingerprint?: string;
};

const key = "pixelpen.agentDraftHistory.v1";
const validCount = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validId = (id: unknown) => typeof id === "string" && /^[a-zA-Z0-9_.-]{1,96}$/.test(id);
function history(): AgentDraftRecord[] {
  try {
    const rows: AgentDraftRecord[] = JSON.parse(localStorage.getItem(key) ?? "[]");
    return rows.filter(row => row && validId(row.docId) && row.docId.startsWith("agent-") && validId(row.sourceTabId)
      && validCount(row.acceptedSeq) && validCount(row.opCount) && validCount(row.baseRevision)
      && (row.operationId == null || validId(row.operationId) && !row.operationId.startsWith("local."))
      && (row.fingerprint == null || /^[0-9a-f]{16}$/.test(row.fingerprint)));
  } catch (error) {
    recordDiagnostic("agent.archiveHistory.read", error, null);
    return [];
  }
}

function store(rows: AgentDraftRecord[]) {
  try {
    localStorage.setItem(key, JSON.stringify(rows.slice(0, 96)));
  } catch (error) {
    // The verified archive remains usable without the optional receipt.
    recordDiagnostic("agent.archiveHistory.save", error, null);
  }
}

export function forgetAgentArchive(docId: string) {
  const rows = history();
  if (rows.some(row => row.docId === docId)) store(rows.filter(row => row.docId !== docId));
}

export function recordAgentArchive(job: StreamDrawing, operationId: string | undefined, digest: string | void) {
  if (!job.info.opCount) return;
  const docId = job.recoveryId;
  const row: AgentDraftRecord = { docId, sourceTabId: job.target.id, baseRevision: job.target.revision,
    acceptedSeq: job.nextSeq - 1, opCount: job.info.opCount, operationId,
    fingerprint: typeof digest === "string" && /^[0-9a-f]{16}$/.test(digest) ? digest : undefined };
  // Keep only the two older slots that can still exist. Bind the digest
  // from this publication only. A later scan may already see another file.
  let older = 0;
  store([row, ...history().filter(item => item.docId !== docId || ++older <= 2)]);
}

export function agentDraftRecord(docId: string, version: number, fingerprint?: string) {
  const record = history().filter(item => item.docId === docId)[version];
  if (!record || !fingerprint || record.fingerprint !== fingerprint) return;
  return record;
}

export type ResumeTarget = {
  source: AgentDraftRecord | undefined;
  docId: string;
  version: number;
  fingerprint: string;
};

// Receipts are scoped to the running desktop. After a restart the same operation
// ID could refer to another write, so validate the whole accepted step.
export function matchesArchive(target: ResumeTarget, receipt: AgentOperationStatus) {
  const row = target.source;
  return !!row && receipt.terminal && receipt.state === "completed" && receipt.tabId === row.sourceTabId
    && receipt.revision === row.baseRevision && receipt.acceptedSeq === row.acceptedSeq
    && receipt.opCount === row.opCount && receipt.autosave?.kind === "draft" && receipt.autosave.recoveryId === target.docId;
}

type Refresh = (rows: RecoverySnapshot[]) => Promise<boolean>;
type OpenCopy<T> = (id: string, slot: number, claim: boolean, row: RecoverySnapshot) => Promise<T>;
type Archive = { doc: PixelDocument; fingerprint?: string };

/** Legacy callers supply a rejecting loader and compare the conflict by identity. */
export async function verifyResumeCopy(row: RecoverySnapshot, version: number, suffix: string,
  refresh: Refresh, open: OpenCopy<Archive>, changed: AppError) {
  const result = await tryVerifyResumeCopy(row, version, suffix, refresh,
    async (...args) => ({ ok: true, value: await open(...args) }), changed);
  if (!result.ok) throw result.error;
  return result.value;
}

export async function tryVerifyResumeCopy(row: RecoverySnapshot, version: number, suffix: string,
  refresh: Refresh, open: OpenCopy<Result<Archive>>, changed: AppError): Promise<Result<{ doc: PixelDocument; target: ResumeTarget }>> {
  const slot = [row, ...(row.previous ?? [])].find(candidate => (candidate.version ?? 0) === version);
  const stale = { ok: false as const, error: changed };
  if (row.path || row.unverified || !row.docId.startsWith("agent-") || !slot) return stale;
  // Read the exact previewed slot without leasing, deleting or rotating it.
  let opened: Result<Archive>;
  try {
    if (!await refresh([row])) return stale;
    opened = await open(row.docId, version, false, row);
  } catch (error) {
    return { ok: false, error: toAppError(error, "IO") };
  }
  if (!opened.ok) return opened;
  const { doc, fingerprint } = opened.value;
  if (!fingerprint || (slot.fingerprint && slot.fingerprint !== fingerprint)) return stale;
  const source = agentDraftRecord(row.docId, version, fingerprint);
  const target: ResumeTarget = { docId: row.docId, version, fingerprint, source };
  return { ok: true, value: { doc: pointCopy(doc, suffix, row.sourcePath), target } };
}
