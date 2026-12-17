/**
 * PRI-1274 (B1 / P1-3): bounded worker-cycle reconcile for tasks waiting on
 * their target turn's text.
 *
 * A submission that bound a session and named a target turn whose text was
 * not yet collectable is created `waiting_for_target_evidence` (the same
 * `recovery` block the PostToolUse receipt fallback writes). The candidate
 * picker excludes those tasks in SQL; THIS reconcile is the only exit from
 * that state: once the host's authorized evidence store holds readable text
 * for the exact (session, target turn), the disposition flips to
 * `ready_for_diagnosis` on the SAME task via the existing expected-value CAS
 * with full status/lease preconditions.
 *
 * PRI-1273 (A2): the flip and the evidence backfill are ONE CAS write. When
 * the caller-injected reader returns the target turn's entries, the SAME
 * original task's top-level `evidence` array and its versioned
 * `painIngress.evidenceClass` (available/entryCount) are persisted together
 * with the disposition flip — real array and count stay consistent, exactly
 * like a submission whose target text existed up front (SPEC-PD-FEEDBACK-
 * RESILIENCE-001 TD §3 step 6). A source-material consent denial is NOT a
 * wait: it reclassifies the task to `blocked_by_source_material_consent`
 * (the picker already excludes that state; only a newly authorized target
 * turn may unblock it).
 *
 * SPEC TD §2.2 ruling 4: the evidence write is preceded by ONE more live
 * authorization read through the existing PRI-1283 R2 port (wired by the
 * host adapter). A consent revocation that lands between the reader's
 * read-time gate and the write therefore persists nothing — the task is
 * reclassified instead. The ledger is a file and the task a SQLite row, so
 * no single transaction spans both: the remaining window is the statement
 * sequence between that last read and the CAS, and the downstream R2
 * assembly/model-boundary filters plus the R3 sweep remain the backstop.
 *
 * Bounded by design: at most `limit` (default 5) rows per scan per cycle, no
 * new Task, no queue, no scheduler, no transcript scanning — the only input
 * beyond the task rows is the caller-injected `readTargetTurnEvidence`
 * probe (the host adapter reads its own authorized governance store).
 */
import { matchesTargetRef, resolvePersistedBehaviorTarget, targetBodyDigest } from './behavior-target-provenance.js';
import type { RuntimeStateManager } from './store/runtime-state-manager.js';
import type { TaskRecord } from './task-status.js';
import { PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION, type PainRecoveryDisposition } from './pain-admission-disposition.js';
import type {
  SourceMaterialAuthorizationPort,
  SourceMaterialDenialReason,
  SourceMaterialHostKind,
} from './source-material-authorization.js';
import type { PainEvidenceEntry } from './pain-signal-bridge.js';

/** Bounded per-cycle work: waiting tasks examined per reconcile run. */
export const TARGET_EVIDENCE_RECONCILE_LIMIT = 5;

/**
 * PRI-1273 (A2): the structured target-turn evidence read the reconcile (and
 * any host adapter probing on its behalf) consumes. The SAME vocabulary the
 * submit path's opportunistic enrichment uses (`pd-mcp-server`
 * submit-assembly imports this type): only `available` carries entries; a
 * consent denial is distinct from "text not yet there"; a store failure is
 * distinct from both.
 */
export type TargetTurnEvidenceRead =
  | { readonly status: 'available'; readonly entries: PainEvidenceEntry[] }
  | { readonly status: 'not_found' }
  | { readonly status: 'blocked_by_consent'; readonly reason: SourceMaterialDenialReason }
  | { readonly status: 'read_failed'; readonly reason: string };

/**
 * r2b (devin finding 0002): rotation cursor scope. A fixed oldest-first
 * window would let permanently-textless tasks (e.g. submitted while
 * ingestion was off) starve every later waiting task. The scan resumes
 * AFTER the last task of the previous full page and wraps to the start
 * whenever a page comes back short — the same reconciliation-cursor
 * authority the fair-share picker uses, with `lastUpdatedAt`/`lastTaskId`
 * holding the (updatedAt, taskId) tuple of the last task examined.
 */
export const TARGET_EVIDENCE_RECONCILE_SCOPE = 'target-evidence-reconcile';

function hostScopedReconcileCursorScope(baseScope: string, hostKind: SourceMaterialHostKind | undefined): string {
  return hostKind === undefined ? baseScope : `${baseScope}:${hostKind}`;
}

export interface TargetEvidenceReconcileReport {
  /** Waiting tasks examined this run (bounded by `limit`). */
  readonly checked: number;
  /** Dispositions flipped to `ready_for_diagnosis`. */
  readonly flipped: number;
  /** Flips whose CAS also backfilled the target-turn evidence entries. */
  readonly backfilled: number;
  /** Dispositions reclassified to `blocked_by_source_material_consent`. */
  readonly blocked: number;
  /** Still waiting (text not yet available) or CAS-lost to a concurrent writer. */
  readonly stillWaiting: number;
  /** Per-task structured failures (malformed payload, store error) — rc-9. */
  readonly errors: readonly string[];
}

export interface ReconcileWaitingTargetEvidenceInput {
  readonly stateManager: Pick<RuntimeStateManager, 'listTasks' | 'updateTaskIfDiagnosticJsonUnchanged' | 'getDiagnosticianServiceCursor' | 'setDiagnosticianServiceCursor'> & { readonly workspaceDir?: string };
  /**
   * PRI-1273: host-adapter probe — read the authorized store for the EXACT
   * (session, target turn). Owns host/workspace semantics AND the
   * source-material consent gate: a denied read returns `blocked_by_consent`,
   * never a fake not-found. The backfill persists exactly what this returns.
   */
  readonly readTargetTurnEvidence: (sessionId: string, targetTurnId: string) => TargetTurnEvidenceRead;
  /**
   * SPEC-PD-FEEDBACK-RESILIENCE-001 TD §2.2 ruling 4 (devin SEC_0001): the
   * LAST source-material authorization check, taken immediately before the
   * evidence CAS. The reader gated on the ledger when it READ; a revocation
   * landing between that read and this write means NO write — the `available`
   * read is turned into a denial and the task is reclassified instead. This
   * is the existing PRI-1283 R2 port (a live ledger read per call), not a new
   * mechanism. PRI-1296: unwired ⇒ no source-material evidence write at all;
   * the task stays waiting with a bounded configuration error.
   */
  readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
  /** Host worker scope: when set, waiting tasks belonging to another governed
   * host are left for that host's worker. This prevents one host's reader or
   * consent state from reclassifying a foreign host's task in a shared workspace. */
  readonly hostKind?: SourceMaterialHostKind;
  readonly nowIso: string;
  readonly limit?: number;
}

interface WaitingTaskFacts {
  readonly task: TaskRecord;
  readonly diagnosticText: string;
  readonly sessionId: string;
  readonly targetTurnId: string;
  /** The task's own persisted `hostKind` (untrusted diagnostic_json) — the
   * host whose consent governs the evidence this task may receive. */
  readonly hostKind: unknown;
  readonly existingDisposition: PainRecoveryDisposition;
}

type ParsedTargetEvidenceTask =
  | { readonly status: 'candidate'; readonly facts: WaitingTaskFacts }
  | { readonly status: 'not_applicable' }
  | { readonly status: 'malformed' };

/** Every consent-governed host, exhaustively (a `Record` over the union, so
 * adding a host without listing it here fails the typecheck). Keyed lookup
 * goes through `Object.hasOwn` — `'constructor'` / `'__proto__'` are not
 * hosts (rc-5). */
const SOURCE_MATERIAL_HOST_KINDS: Readonly<Record<SourceMaterialHostKind, true>> = {
  codex: true, workbuddy: true, openclaw: true,
};

function isSourceMaterialHostKind(value: unknown): value is SourceMaterialHostKind {
  return typeof value === 'string' && Object.hasOwn(SOURCE_MATERIAL_HOST_KINDS, value);
}

type PreWriteAuthorizationGate =
  | { readonly outcome: 'authorized' }
  | { readonly outcome: 'denied'; readonly reason: SourceMaterialDenialReason }
  | { readonly outcome: 'host_invalid' };

/**
 * Ruling 4: one live authorization read for the task's governing host, taken
 * right before the evidence write. A persisted `hostKind` that is missing or
 * foreign cannot be authorization-checked — such a write fails closed
 * (`host_invalid`), it never skips the check.
 */
function preWriteAuthorizationGate(hostKind: unknown, port: SourceMaterialAuthorizationPort): PreWriteAuthorizationGate {
  if (!isSourceMaterialHostKind(hostKind)) return { outcome: 'host_invalid' };
  const decision = port.isHostSourceMaterialAuthorized(hostKind);
  return decision.authorized
    ? { outcome: 'authorized' }
    : { outcome: 'denied', reason: decision.reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read the existing diagnostic's history, not a new host observation.
 * The bridge persists an optional capturedAt on these notes. Preserve the
 * original objects/order; never treat that timestamp as host-target proof. */
export function validatePersistedPainEvidence(value: unknown): readonly PainEvidenceEntry[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  return value.every((entry): entry is PainEvidenceEntry =>
    isRecord(entry)
    && typeof entry.sourceRef === 'string' && entry.sourceRef.trim().length > 0
    && typeof entry.note === 'string' && entry.note.trim().length > 0
    && Object.keys(entry).every((key) => key === 'sourceRef' || key === 'note' || key === 'capturedAt')
    && (!Object.hasOwn(entry, 'capturedAt') || (typeof entry.capturedAt === 'string' && entry.capturedAt.trim().length > 0))
  ) ? value : null;
}

/**
 * rc-4: the entries array from the host adapter is validated element-by-
 * element before anything is persisted — an entry is exactly
 * `{sourceRef, note}` with non-empty bounded strings, the same shape the
 * submit path's enrichment writes. Invalid input is a read failure, never a
 * partially-persisted evidence array.
 *
 * PR #2865 P2-1: the strict two-key shape is also what keeps an observation's
 * time out of the diagnosis. A governance observation's `observed_at` is PD's
 * observation/ingestion clock — hook delivery for `live_hook` rows; the host
 * record's timestamp, or the decoder's clock when the record carries none,
 * for `transcript` rows — never a provable ORIGINAL EVENT time. The readers
 * (`pd-mcp-server` submit-assembly and the three host receipt fallbacks)
 * therefore emit only `{sourceRef, note}`, and an entry that carries
 * `capturedAt` / `observedAt` is rejected as a whole (fail closed): temporal
 * visibility of governance evidence stays unknown until a persisted
 * time-provenance marker exists.
 */
export function validateTargetTurnEvidenceEntries(entries: readonly unknown[]): PainEvidenceEntry[] | null {
  const validated: PainEvidenceEntry[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) return null;
    const keys = Object.keys(entry);
    if (keys.length !== 2 || !keys.includes('sourceRef') || !keys.includes('note')) return null;
    const {sourceRef, note} = entry;
    if (typeof sourceRef !== 'string' || sourceRef.length === 0 || sourceRef.length > 500) return null;
    if (typeof note !== 'string' || note.length === 0) return null;
    validated.push({ sourceRef, note });
  }
  return validated;
}

/**
 * One evidence admission rule for direct submit, receipt recovery, and
 * worker backfill. Shape alone cannot prove the returned body's host/action, and a
 * contradictory body at the same reference cannot become a snapshot.
 */
export function validateScopedTargetTurnEvidenceEntries(
  entries: unknown,
  target: { readonly hostKind: SourceMaterialHostKind; readonly sessionId: string; readonly targetTurnId: string },
): PainEvidenceEntry[] | null {
  if (!Array.isArray(entries)) return null;
  const checked = validateTargetTurnEvidenceEntries(entries);
  if (checked === null || checked.length === 0) return null;
  const byRef = new Map<string, PainEvidenceEntry>();
  for (const entry of checked) {
    if (!entry.note.trim() || !matchesTargetRef(entry.sourceRef, target.hostKind, target.sessionId, target.targetTurnId)) return null;
    const existing = byRef.get(entry.sourceRef);
    if (existing !== undefined && existing.note !== entry.note) return null;
    if (existing === undefined) byRef.set(entry.sourceRef, entry);
  }
  return [...byRef.values()];
}

/** Parse a waiting task's persisted facts. Other recovery states are outside
 * this reconcile; a waiting row without the verified session + target its
 * state promises is malformed and must be surfaced rather than silently
 * dropped (rc-9). */
function parseWaitingTaskFacts(task: TaskRecord): ParsedTargetEvidenceTask {
  if (task.diagnosticJson === null || task.diagnosticJson === undefined) return { status: 'malformed' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(task.diagnosticJson);
  } catch {
    return { status: 'malformed' };
  }
  if (!isRecord(parsed)) return { status: 'malformed' };
  const {recovery} = parsed;
  if (!isRecord(recovery) || recovery.state !== 'waiting_for_target_evidence') return { status: 'not_applicable' };
  const {painIngress} = parsed;
  const verified = isRecord(painIngress) ? painIngress.verifiedHostSession : undefined;
  if (!isRecord(verified) || verified.status !== 'verified') return { status: 'malformed' };
  const {sessionId} = verified;
  const {targetTurnId} = verified;
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { status: 'malformed' };
  if (typeof targetTurnId !== 'string' || targetTurnId.length === 0) return { status: 'malformed' };
  const attemptCount = typeof recovery.attemptCount === 'number' && Number.isInteger(recovery.attemptCount) && recovery.attemptCount >= 1
    ? recovery.attemptCount
    : 1;
  // The receiptRef identity fields are re-validated field-by-field — a
  // malformed ref is dropped (the flip does not depend on it), never cast.
  const rawRef = isRecord(recovery.receiptRef) ? recovery.receiptRef : undefined;
  const receiptRef = rawRef !== undefined
    && typeof rawRef.schemaVersion === 'string'
    && typeof rawRef.capability === 'string'
    && typeof rawRef.status === 'string'
    && typeof rawRef.toolCallId === 'string'
    && typeof rawRef.receivedAt === 'string'
    ? {
      schemaVersion: rawRef.schemaVersion,
      capability: rawRef.capability,
      status: rawRef.status,
      toolCallId: rawRef.toolCallId,
      receivedAt: rawRef.receivedAt,
    }
    : undefined;
  return {
    status: 'candidate',
    facts: {
      task,
      diagnosticText: task.diagnosticJson,
      sessionId,
      targetTurnId,
      hostKind: parsed.hostKind,
      existingDisposition: {
        schemaVersion: PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION,
        state: 'waiting_for_target_evidence',
        reasonCode: typeof recovery.reasonCode === 'string' ? recovery.reasonCode : 'target_turn_text_pending',
        attemptCount,
        lastCheckedAt: typeof recovery.lastCheckedAt === 'string' ? recovery.lastCheckedAt : new Date(0).toISOString(),
        ...(receiptRef !== undefined ? { receiptRef } : {}),
      },
    },
  };
}

/**
 * PRI-1273 (A2): build the ONE CAS payload for a task whose target-turn
 * evidence has arrived. The disposition flip, the top-level `evidence`
 * array and `painIngress.evidenceClass` ride the SAME conditional UPDATE —
 * a concurrent writer cannot observe the flip without the evidence, or the
 * evidence without the count (SPEC TD §3 steps 6–7). Existing history has
 * already been checked independently of the fresh host response.
 */
function buildBackfillPatch(input: {
  readonly diagnostic: Record<string, unknown>;
  readonly facts: WaitingTaskFacts;
  readonly existingEvidence: readonly PainEvidenceEntry[];
  readonly entries: readonly PainEvidenceEntry[];
  readonly alreadySealed: boolean;
  readonly nowIso: string;
}): { readonly newRecord: Record<string, unknown>; readonly backfilled: boolean } {
  const {diagnostic, facts, entries, nowIso} = input;
  const disposition: PainRecoveryDisposition = {
    ...facts.existingDisposition,
    state: 'ready_for_diagnosis',
    reasonCode: 'target_evidence_arrived',
    attemptCount: facts.existingDisposition.attemptCount + 1,
    lastCheckedAt: nowIso,
    resolvedAt: nowIso,
  };
  const painIngress = isRecord(diagnostic.painIngress) ? diagnostic.painIngress : {};
  // A sealed snapshot may already have arrived through another trusted
  // path. Never replace it with another view of the same action.
  if (input.alreadySealed) {
    return { newRecord: { ...diagnostic, recovery: disposition }, backfilled: false };
  }
  // Keep independently submitted notes while recording the missing exact
  // target. The two no longer compete for the same context slot.
  const combined = [...input.existingEvidence, ...entries];
  return {
    newRecord: {
      ...diagnostic,
      evidence: combined,
      painIngress: { ...painIngress, targetBodyDigest: targetBodyDigest(combined), evidenceClass: { status: 'available' as const, entryCount: combined.length } },
      recovery: disposition,
    },
    backfilled: true,
  };
}

/**
 * One bounded reconcile pass. Never throws: every failure lands in the
 * report's `errors` (bounded, ids + codes only).
 */
export async function reconcileWaitingTargetEvidenceTasks(
  input: ReconcileWaitingTargetEvidenceInput,
): Promise<TargetEvidenceReconcileReport> {
  const limit = Math.max(1, Math.min(input.limit ?? TARGET_EVIDENCE_RECONCILE_LIMIT, 25));
  let checked = 0;
  let flipped = 0;
  let backfilled = 0;
  let blocked = 0;
  let stillWaiting = 0;
  const errors: string[] = [];

  // r2b (devin finding 0002): rotate through the waiting set — resume after
  // the last examined task of the previous FULL page; a short page means the
  // set's tail was reached, so the cursor resets and the next pass wraps to
  // the oldest again. No waiting task can permanently occupy the window.
  const waitingCursorScope = hostScopedReconcileCursorScope(TARGET_EVIDENCE_RECONCILE_SCOPE, input.hostKind);
  const cursor = await input.stateManager.getDiagnosticianServiceCursor(waitingCursorScope);
  const resumeAfter = cursor !== null && cursor.lastUpdatedAt.length > 0
    ? { updatedAt: cursor.lastUpdatedAt, taskId: cursor.lastTaskId }
    : undefined;
  let waiting = await input.stateManager.listTasks({
    taskKind: 'diagnostician',
    statuses: ['pending', 'retry_wait'],
    recoveryState: 'waiting_for_target_evidence',
    ...(input.hostKind !== undefined ? { diagnosticHostKind: input.hostKind } : {}),
    orderBy: 'updated_at_asc',
    ...(resumeAfter !== undefined ? { afterCursor: resumeAfter } : {}),
    limit,
  });
  if (resumeAfter !== undefined && waiting.length === 0) {
    // The persisted resume point sits at/past the waiting set's tail (the
    // previous page came back FULL — e.g. exactly `limit` waiting tasks —
    // so everything still waiting sorts at-or-before it). Resuming from it
    // returns an empty page on every pass and, because a stale cursor is
    // only ever rewritten when a page is non-empty, the set would stall
    // permanently. Wrap to the first page IN THE SAME PASS so the cycle's
    // bounded examination still happens instead of wasting a worker cycle.
    waiting = await input.stateManager.listTasks({
      taskKind: 'diagnostician',
      statuses: ['pending', 'retry_wait'],
      recoveryState: 'waiting_for_target_evidence',
      ...(input.hostKind !== undefined ? { diagnosticHostKind: input.hostKind } : {}),
      orderBy: 'updated_at_asc',
      limit,
    });
  }
  if (waiting.length > 0) {
    const last = waiting[waiting.length - 1];
    if (last === undefined) throw new Error('unreachable: non-empty page has a last element');
    // Full page → continue after it next cycle; short page → wrap to start.
    const nextCursor = waiting.length === limit
      ? { lastUpdatedAt: last.updatedAt, lastTaskId: last.taskId }
      : { lastUpdatedAt: '', lastTaskId: '' };
    await input.stateManager.setDiagnosticianServiceCursor(waitingCursorScope, nextCursor);
  } else if (resumeAfter !== undefined) {
    // The stale resume point yielded nothing even after the wrap — the
    // waiting set drained. Clear the cursor so the next pass scans cleanly
    // from the start rather than resuming past a dead position forever.
    await input.stateManager.setDiagnosticianServiceCursor(waitingCursorScope, { lastUpdatedAt: '', lastTaskId: '' });
  }

  for (const task of waiting) {
    const parsedFacts = parseWaitingTaskFacts(task);
    if (parsedFacts.status === 'not_applicable') continue;
    if (parsedFacts.status === 'malformed') {
      // A waiting task without its promised verified session + target turn
      // is a malformed payload — reported, never silently dropped (rc-9).
      errors.push(`target_evidence_reconcile_payload_invalid:taskId=${task.taskId}`);
      continue;
    }
    const {facts} = parsedFacts;
    if (input.hostKind !== undefined && facts.hostKind !== input.hostKind) {
      if (!isSourceMaterialHostKind(facts.hostKind)) {
        errors.push(`target_evidence_reconcile_host_invalid:taskId=${task.taskId}`);
      }
      continue;
    }
    checked += 1;
    if (!isSourceMaterialHostKind(facts.hostKind)) {
      errors.push(`target_evidence_reconcile_host_kind_invalid:taskId=${task.taskId}`);
      stillWaiting += 1;
      continue;
    }
    const target = resolvePersistedBehaviorTarget(task, input.stateManager.workspaceDir);
    if (target.status !== 'verified') {
      errors.push(`target_evidence_reconcile_target_identity_unverified:taskId=${task.taskId}`);
      stillWaiting += 1;
      continue;
    }
    let parsedRecord: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(facts.diagnosticText);
      parsedRecord = isRecord(parsed) ? parsed : {};
    } catch {
      errors.push(`target_evidence_reconcile_payload_invalid:taskId=${task.taskId}`);
      continue;
    }
    const writeBlocked = async (reason: SourceMaterialDenialReason): Promise<void> => {
      // PRI-1273 / PRI-1283: a source-material denial is a DIFFERENT state
      // from waiting — persist the block with its reason code so the read
      // model shows why, and never mix it back into the waiting set.
      try {
        const disposition: PainRecoveryDisposition = {
          ...facts.existingDisposition,
          state: 'blocked_by_source_material_consent',
          reasonCode: `target_turn_source_material_${reason}`,
          attemptCount: facts.existingDisposition.attemptCount + 1,
          lastCheckedAt: input.nowIso,
        };
        const updated = await input.stateManager.updateTaskIfDiagnosticJsonUnchanged(
          task.taskId,
          facts.diagnosticText,
          { diagnosticJson: JSON.stringify({ ...parsedRecord, recovery: disposition }) },
          {
            expectedStatus: task.status,
            expectedLeaseOwner: task.leaseOwner ?? null,
            expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
            expectedLeaseGeneration: task.leaseGeneration ?? 0,
            expectedAttemptCount: task.attemptCount,
          },
        );
        if (updated !== null) {
          blocked += 1;
        } else {
          stillWaiting += 1;
        }
      } catch (error: unknown) {
        errors.push(`target_evidence_reconcile_failed:taskId=${task.taskId}:${error instanceof Error ? Array.from(error.message).slice(0, 80).join('') : 'unknown'}`);
      }
    };
    // The final CAS authorization is not authorization to read body text.
    if (!input.sourceMaterialAuthorization) {
      errors.push(`target_evidence_reconcile_authorization_unavailable:taskId=${task.taskId}`);
      stillWaiting += 1;
      continue;
    }
    const before = input.sourceMaterialAuthorization.isHostSourceMaterialAuthorized(target.hostKind);
    if (!before.authorized) {
      await writeBlocked(before.reason);
      continue;
    }
    const existingEvidence = validatePersistedPainEvidence(parsedRecord.evidence);
    if (existingEvidence === null) {
      errors.push(`target_evidence_existing_invalid:taskId=${task.taskId}`);
      stillWaiting += 1;
      continue;
    }
    const alreadySealed = target.sealedExcerpts.length > 0;
    const read: TargetTurnEvidenceRead = alreadySealed
      ? { status: 'available', entries: target.sealedExcerpts.map(({ sourceRef, note }) => ({ sourceRef, note })) }
      : input.readTargetTurnEvidence(target.sessionId, target.targetTurnId);
    if (read.status === 'not_found') {
      stillWaiting += 1;
      continue;
    }
    if (read.status === 'read_failed') {
      // Observable degradation, bounded code + reason (rc-9): the task keeps
      // waiting and is re-examined on a later cycle.
      errors.push(`target_evidence_read_failed:taskId=${task.taskId}:${read.reason.slice(0, 80)}`);
      stillWaiting += 1;
      continue;
    }
    if (read.status === 'blocked_by_consent') {
      await writeBlocked(read.reason);
      continue;
    }
    try {
      const entries = validateScopedTargetTurnEvidenceEntries(read.entries, target);
      if (entries === null) {
        errors.push(`target_evidence_read_invalid_entries:taskId=${task.taskId}`);
        stillWaiting += 1;
        continue;
      }
      const patch = buildBackfillPatch({ diagnostic: parsedRecord, facts, existingEvidence, entries, alreadySealed, nowIso: input.nowIso });
      // TD §2.2 ruling 4 (devin SEC_0001): entries are validated and the full
      // patch is built BEFORE the final live authorization read. After this
      // gate there is no intervening async work other than the conditional CAS
      // itself.
      const gate = preWriteAuthorizationGate(facts.hostKind, input.sourceMaterialAuthorization);
      if (gate.outcome === 'host_invalid') {
        errors.push(`target_evidence_reconcile_host_kind_invalid:taskId=${task.taskId}`);
        stillWaiting += 1;
        continue;
      }
      if (gate.outcome === 'denied') {
        await writeBlocked(gate.reason);
        continue;
      }
      // Status/lease preconditions (P1-4 parity): a worker that leased or
      // finished the task in the read→write window defeats the flip in the
      // same statement as the diagnostic_json comparison.
      const updated = await input.stateManager.updateTaskIfDiagnosticJsonUnchanged(
        task.taskId,
        facts.diagnosticText,
        { diagnosticJson: JSON.stringify(patch.newRecord) },
        {
          expectedStatus: task.status,
          expectedLeaseOwner: task.leaseOwner ?? null,
          expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
          expectedLeaseGeneration: task.leaseGeneration ?? 0,
          expectedAttemptCount: task.attemptCount,
        },
      );
      if (updated !== null) {
        flipped += 1;
        if (patch.backfilled) backfilled += 1;
      } else {
        // Lost a race — the concurrent writer's state wins; re-checked next cycle.
        stillWaiting += 1;
      }
    } catch (error: unknown) {
      errors.push(`target_evidence_reconcile_failed:taskId=${task.taskId}:${error instanceof Error ? Array.from(error.message).slice(0, 80).join('') : 'unknown'}`);
    }
  }

  return { checked, flipped, backfilled, blocked, stillWaiting, errors };
}
