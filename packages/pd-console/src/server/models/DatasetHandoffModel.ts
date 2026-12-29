/**
 * DatasetHandoffModel — SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §10:
 * 「按现有工作区和原生 ID 提供只读映射」.
 *
 * A READ-ONLY workspace-level mapping for the dataset SPEC (its consumer):
 * one row per canonical Pain, locating — by native ID, never by copying —
 * host & version, the raw trajectory reference and its order provenance, the
 * first-visible time, the admitted correction, the task(s) and attempts, the
 * candidate, the approval, the principle and activation version, delivery
 * counts, follow-up opportunities, gaps, drill markers and a source summary.
 * Original evidence stays in its own store; the mapping is rebuildable and is
 * NEVER a governance write source.
 *
 * The consumer contract (`validateHandoffSnapshot`) enforces the five SPEC
 * invariants — ID 冲突 / 时间错位 / 缺项 / 同源重复 / 测试污染 — on every
 * snapshot the builder emits, and the tests prove each negative is rejected.
 */
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from '@principles/host-runtime/workspace-database';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { readLedgerState } from '@principles/core/principle-tree-ledger';

export interface HandoffRow {
  /** Canonical Pain id — the row key; unique across the snapshot (ID-冲突 guard). */
  readonly canonicalPainId: string;
  readonly hostKind: string;
  /** Host version from the rollout's environment snapshot, when one exists. */
  readonly hostVersion: string | null;
  /** The native trajectory reference: rollout identity + proven order window. */
  readonly trajectory: { readonly rolloutIdentity: string; readonly orderedObservations: number; readonly unorderedObservations: number } | null;
  /** First-visible time = the earliest durable timestamp of this Pain's chain. */
  readonly firstVisibleAt: string;
  readonly admittedCorrection: { readonly logicalObservationKey: string; readonly admittedAt: string } | null;
  readonly tasks: readonly { readonly taskId: string; readonly status: string; readonly attempts: number }[];
  readonly candidateId: string | null;
  readonly approvalStatus: string | null;
  readonly principleId: string | null;
  readonly activation: { readonly activationId: string; readonly version: number } | null;
  readonly deliveries: number;
  readonly followUpOpportunities: number;
  /** Known gaps of this row (missing links the mapping itself detected). */
  readonly gaps: readonly string[];
  /** True when any linked evidence row is test-origin (测试污染 marker). */
  readonly drillMarker: boolean;
  readonly sourceSummary: string;
}

export interface HandoffSnapshot {
  readonly schemaVersion: 'pd.datasetHandoff.v1';
  readonly workspace: string;
  readonly generatedAt: string;
  readonly rows: readonly HandoffRow[];
}

export interface HandoffProblem {
  readonly code: 'id_conflict' | 'time_misaligned' | 'missing_item' | 'same_source_duplicate' | 'test_contamination';
  readonly detail: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function hostIdentity(host: string, identity: string): string {
  return JSON.stringify([host, identity]);
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** The five SPEC consumer invariants. An empty problem list = consumable. */
export function validateHandoffSnapshot(snapshot: HandoffSnapshot): readonly HandoffProblem[] {
  const problems: HandoffProblem[] = [];
  const seenIds = new Map<string, number>();
  const seenSources = new Map<string, number>();
  for (const row of snapshot.rows) {
    // ID 冲突: one canonical id, one row.
    const count = (seenIds.get(row.canonicalPainId) ?? 0) + 1;
    seenIds.set(row.canonicalPainId, count);
    if (count > 1) problems.push({ code: 'id_conflict', detail: `duplicate canonicalPainId ${row.canonicalPainId}` });
    // 同源重复: the same (host, rollout) may serve many pains, but the same
    // admission key may not appear on two rows.
    const sourceKey = row.admittedCorrection?.logicalObservationKey;
    if (sourceKey !== null && sourceKey !== undefined) {
      const sourceCount = (seenSources.get(sourceKey) ?? 0) + 1;
      seenSources.set(sourceKey, sourceCount);
      if (sourceCount > 1) problems.push({ code: 'same_source_duplicate', detail: `admission ${sourceKey} mapped to more than one pain` });
    }
    // 时间错位: every timestamp in the chain must be >= firstVisibleAt.
    const admissionAt = row.admittedCorrection?.admittedAt;
    if (admissionAt !== undefined && admissionAt < row.firstVisibleAt) {
      problems.push({ code: 'time_misaligned', detail: `${row.canonicalPainId}: admission ${admissionAt} precedes firstVisibleAt ${row.firstVisibleAt}` });
    }
    // 缺项: a row with a candidate but no approval, or an activation without a
    // principle, is incomplete — the mapping must say so, not hide it.
    if (row.candidateId !== null && row.approvalStatus === null && !row.gaps.includes('approval_missing')) {
      problems.push({ code: 'missing_item', detail: `${row.canonicalPainId}: candidate without approval and no recorded gap` });
    }
    if (row.activation !== null && row.principleId === null) {
      problems.push({ code: 'missing_item', detail: `${row.canonicalPainId}: activation without principle` });
    }
    // 测试污染: test-origin evidence must be marked, never silently included.
    if (row.drillMarker === false && row.sourceSummary.includes('test-fixture')) {
      problems.push({ code: 'test_contamination', detail: `${row.canonicalPainId}: test-origin evidence present but unmarked` });
    }
  }
  return problems;
}

function tableExists(db: Database.Database, tableName: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(tableName) !== undefined;
}

function openReadonly(dbPath: string): Database.Database | null {
  if (!fs.existsSync(dbPath)) return null;
  try {
    return openSqliteDatabase(dbPath, { readonly: true });
  } catch {
    return null;
  }
}

interface AssembleInput {
  readonly workspaceDir: string;
  readonly trajectory: Database.Database | null;
  readonly state: Database.Database | null;
  readonly generatedAt: string;
}

function assemble(input: AssembleInput): HandoffSnapshot {
  const { workspaceDir, trajectory, state, generatedAt } = input;
  if (trajectory === null || !tableExists(trajectory, 'pain_events')) {
    return { schemaVersion: 'pd.datasetHandoff.v1', workspace: workspaceDir, generatedAt, rows: [] };
  }

  // 1. One row per canonical pain (host-native identity stays the join key).
  const pains = trajectory
    .prepare('SELECT canonical_pain_id, host_kind, created_at, runtime_task_id FROM pain_events WHERE canonical_pain_id IS NOT NULL')
    .all() as unknown;

  // 2. Admission markers (index by canonical pain).
  const admissions = new Map<string, { logicalObservationKey: string; admittedAt: string; hostKind: string; rolloutIdentity: string; rootSessionId: string }>();
  if (tableExists(trajectory, 'governance_signal_admissions')) {
    const rows: unknown = trajectory
      .prepare("SELECT canonical_pain_id, logical_observation_key, host_kind, rollout_identity, root_session_id, updated_at, created_at FROM governance_signal_admissions WHERE decision = 'admitted' AND canonical_pain_id IS NOT NULL")
      .all();
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const painId = str(row.canonical_pain_id);
        const key = str(row.logical_observation_key);
        const hostKind = str(row.host_kind);
        const rolloutIdentity = str(row.rollout_identity);
        const rootSessionId = str(row.root_session_id);
        if (painId === null || key === null || hostKind === null || rolloutIdentity === null || rootSessionId === null) continue;
        admissions.set(painId, { logicalObservationKey: key, admittedAt: str(row.updated_at) ?? str(row.created_at) ?? '', hostKind, rolloutIdentity, rootSessionId });
      }
    }
  }

  // 3. Trajectory provenance per admission (rollout + order window + test marks
  //    + host version from the rollout's environment snapshot).
  const provenance = new Map<string, { rolloutIdentity: string; ordered: number; unordered: number; testMarked: boolean }>();
  if (tableExists(trajectory, 'governance_observations')) {
    const rows: unknown = trajectory
      .prepare(`SELECT host_kind, rollout_identity,
          SUM(CASE WHEN source_order IS NULL THEN 0 ELSE 1 END) AS ordered_n,
          SUM(CASE WHEN source_order IS NULL THEN 1 ELSE 0 END) AS unordered_n,
          SUM(CASE WHEN source = 'test-fixture' THEN 1 ELSE 0 END) AS test_n
        FROM governance_observations GROUP BY host_kind, rollout_identity`)
      .all();
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const rollout = str(row.rollout_identity);
        const host = str(row.host_kind);
        if (rollout === null || host === null) continue;
        provenance.set(hostIdentity(host, rollout), { rolloutIdentity: rollout, ordered: num(row.ordered_n), unordered: num(row.unordered_n), testMarked: num(row.test_n) > 0 });
      }
    }
  }
  const hostVersionBySession = new Map<string, string>();
  if (tableExists(trajectory, 'environment_snapshots')) {
    const rows: unknown = trajectory
      .prepare(`SELECT session_id, host_kind, host_version, MAX(captured_at) AS latest
        FROM environment_snapshots WHERE host_version IS NOT NULL GROUP BY session_id, host_kind`)
      .all();
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (isRecord(row)) {
          const session = str(row.session_id);
          const version = str(row.host_version);
          const host = str(row.host_kind);
          if (session !== null && version !== null && host !== null) hostVersionBySession.set(hostIdentity(host, session), version);
        }
      }
    }
  }
  const opportunitiesByActivation = new Map<string, number>();
  if (tableExists(trajectory, 'observation_opportunities')) {
    const rows: unknown = trajectory
      .prepare('SELECT winning_activation_id AS activation, COUNT(*) AS n FROM observation_opportunities WHERE winning_activation_id IS NOT NULL GROUP BY winning_activation_id')
      .all();
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (isRecord(row)) {
          const activation = str(row.activation);
          if (activation !== null) opportunitiesByActivation.set(activation, num(row.n));
        }
      }
    }
  }

  // 4. State-side facts (tasks / candidates / approvals / activations / ledger).
  // Task attempts live in the `runs` table (one row per attempt), not on the
  // task row — counted per task when runs exists, else honestly 0.
  const tasksByPain = new Map<string, { taskId: string; status: string; attempts: number }[]>();
  const candidatesByTask = new Map<string, { candidateId: string; artifactId: string }[]>();
  let approvalByCandidate: Map<string, string> = new Map();
  let activationByArtifact: Map<string, { activationId: string; version: number; deactivated: number }> = new Map();
  let principleByCandidate: Map<string, string> = new Map();
  let applicationsByActivation = new Map<string, number>();
  if (state !== null) {
    const attemptsByTask = new Map<string, number>();
    if (tableExists(state, 'runs')) {
      const runRows: unknown = state.prepare('SELECT task_id, COUNT(*) AS n FROM runs WHERE task_id IS NOT NULL GROUP BY task_id').all();
      if (Array.isArray(runRows)) {
        for (const row of runRows) {
          if (isRecord(row)) {
            const taskId = str(row.task_id);
            if (taskId !== null) attemptsByTask.set(taskId, num(row.n));
          }
        }
      }
    }
    if (tableExists(state, 'tasks')) {
      const rows: unknown = state.prepare('SELECT task_id, task_kind, status, input_ref FROM tasks WHERE input_ref IS NOT NULL ORDER BY created_at, task_id').all();
      if (Array.isArray(rows)) {
        const painByDiagnosisTask = new Map<string, string>();
        const appendTask = (painId: string, taskId: string, status: string): void => {
          const list = tasksByPain.get(painId) ?? [];
          list.push({ taskId, status, attempts: attemptsByTask.get(taskId) ?? 0 });
          tasksByPain.set(painId, list);
        };
        for (const row of rows) {
          if (!isRecord(row)) continue;
          const painId = str(row.input_ref);
          const taskId = str(row.task_id);
          if (painId === null || taskId === null) continue;
          appendTask(painId, taskId, str(row.status) ?? 'unknown');
          if (row.task_kind === 'diagnostician') painByDiagnosisTask.set(taskId, painId);
        }
        // SplitDiagnosticianRunner writes all three stage tasks with input_ref
        // pointing at the parent diagnosis task, not directly at the pain.
        for (const row of rows) {
          if (!isRecord(row) || (row.task_kind !== 'diag_rootcause' && row.task_kind !== 'diag_distiller' && row.task_kind !== 'diag_router')) continue;
          const taskId = str(row.task_id);
          const parent = str(row.input_ref);
          const painId = parent === null ? undefined : painByDiagnosisTask.get(parent);
          if (taskId !== null && painId !== undefined && !(tasksByPain.get(painId) ?? []).some(task => task.taskId === taskId)) {
            appendTask(painId, taskId, str(row.status) ?? 'unknown');
          }
        }
      }
    }
    if (tableExists(state, 'approvals')) {
      const rows: unknown = state.prepare('SELECT approval_id, artifact_id, status FROM approvals').all();
      if (Array.isArray(rows)) {
        approvalByCandidate = new Map();
        for (const row of rows) {
          if (isRecord(row)) {
            const artifact = str(row.artifact_id);
            const status = str(row.status);
            if (artifact !== null && status !== null) approvalByCandidate.set(artifact, status);
          }
        }
      }
    }
    if (tableExists(state, 'activations')) {
      const versionRows = tableExists(state, 'activation_control_states')
        ? state.prepare('SELECT activation_id, version FROM activation_control_states').all()
        : [];
      const versionByActivation = new Map<string, number>();
      if (Array.isArray(versionRows)) {
        for (const row of versionRows) {
          if (isRecord(row)) {
            const activation = str(row.activation_id);
            if (activation !== null) versionByActivation.set(activation, num(row.version) || 1);
          }
        }
      }
      const rows: unknown = state.prepare('SELECT activation_id, artifact_id, deactivated_at FROM activations').all();
      if (Array.isArray(rows)) {
        activationByArtifact = new Map();
        for (const row of rows) {
          if (isRecord(row)) {
            const activation = str(row.activation_id);
            const artifact = str(row.artifact_id);
            if (activation !== null && artifact !== null) {
              activationByArtifact.set(artifact, { activationId: activation, version: versionByActivation.get(activation) ?? 1, deactivated: row.deactivated_at === null ? 0 : 1 });
            }
          }
        }
      }
    }
    if (tableExists(state, 'principle_applications')) {
      const rows: unknown = state.prepare('SELECT activation_id, COUNT(*) AS n FROM principle_applications WHERE activation_id IS NOT NULL GROUP BY activation_id').all();
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (isRecord(row)) {
            const activation = str(row.activation_id);
            if (activation !== null) applicationsByActivation.set(activation, num(row.n));
          }
        }
      }
    }
    if (tableExists(state, 'principle_candidates') && tableExists(state, 'artifacts') && tableExists(state, 'runs')) {
      // Candidate identity is authoritative; unrelated artifacts on the same
      // task and other rounds cannot substitute for its recorded owning run.
      const rows: unknown = state.prepare(`SELECT pc.candidate_id, pc.artifact_id, pc.task_id
        FROM principle_candidates pc
        JOIN artifacts a ON a.artifact_id = pc.artifact_id AND a.task_id = pc.task_id AND a.run_id = pc.source_run_id
        JOIN runs r ON r.run_id = pc.source_run_id AND r.task_id = pc.task_id`).all();
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (!isRecord(row)) continue;
          const candidateId = str(row.candidate_id);
          const artifactId = str(row.artifact_id);
          const taskId = str(row.task_id);
          if (candidateId === null || artifactId === null || taskId === null) continue;
          const candidates = candidatesByTask.get(taskId) ?? [];
          candidates.push({ candidateId, artifactId });
          candidatesByTask.set(taskId, candidates);
        }
      }
    }
  }

  // 5. Principle ownership lives in the LEDGER: a bound candidate names its
  //    principle (ruleCandidateBindings latest revision, action 'bind'). An
  //    unreadable/empty ledger leaves the principle null — the row records a
  //    gap instead of inventing the link.
  try {
    const { ledger } = readLedgerState(path.join(workspaceDir, '.state'));
    const bindings = ledger.tree.ruleCandidateBindings ?? {};
    for (const [candidateId, history] of Object.entries(bindings)) {
      const latest = history?.revisions?.at(-1);
      if (latest !== undefined && latest.action === 'bind' && typeof latest.principleId === 'string') {
        principleByCandidate.set(candidateId, latest.principleId);
      }
    }
  } catch {
    // ledger absent or not migrated — the gap semantics below carry it
  }

  const rows: HandoffRow[] = [];
  if (Array.isArray(pains)) {
    for (const pain of pains) {
      if (!isRecord(pain)) continue;
      const canonicalPainId = str(pain.canonical_pain_id);
      if (canonicalPainId === null) continue;
      const hostKind = str(pain.host_kind) ?? 'unknown';
      const recordedAdmission = admissions.get(canonicalPainId);
      const admission = recordedAdmission?.hostKind === hostKind ? recordedAdmission : null;
      const rollout = admission?.rolloutIdentity ?? null;
      const provenanceEntry = rollout !== null ? provenance.get(hostIdentity(hostKind, rollout)) ?? null : null;
      const tasks = tasksByPain.get(canonicalPainId) ?? [];
      const candidates = tasks.flatMap(task => candidatesByTask.get(task.taskId) ?? []);
      // V1 exposes one candidate. Multiple real identities cannot be squeezed
      // into that row truthfully, so report ambiguity instead of guessing.
      const selected = candidates.length === 1 ? candidates[0] : undefined;
      const artifact = selected?.artifactId ?? null;
      const candidateId = selected?.candidateId ?? null;
      const approval = artifact !== null ? approvalByCandidate.get(artifact) ?? null : null;
      const activation = artifact !== null ? activationByArtifact.get(artifact) ?? null : null;
      const principle = candidateId !== null ? principleByCandidate.get(candidateId) ?? null : null;
      const gaps: string[] = [];
      if (candidates.length > 1) gaps.push('candidate_ambiguous');
      if (recordedAdmission !== undefined && admission === null) gaps.push('admission_host_mismatch');
      if (candidateId !== null && approval === null) gaps.push('approval_missing');
      if (activation !== null && principle === null) gaps.push('principle_missing');
      rows.push({
        canonicalPainId,
        hostKind,
        hostVersion: admission !== null ? hostVersionBySession.get(hostIdentity(hostKind, admission.rootSessionId)) ?? null : null,
        trajectory: provenanceEntry === null ? null : {
          rolloutIdentity: provenanceEntry.rolloutIdentity,
          orderedObservations: provenanceEntry.ordered,
          unorderedObservations: provenanceEntry.unordered,
        },
        firstVisibleAt: str(pain.created_at) ?? generatedAt,
        admittedCorrection: admission === null ? null : { logicalObservationKey: admission.logicalObservationKey, admittedAt: admission.admittedAt },
        tasks,
        candidateId,
        approvalStatus: approval,
        principleId: principle,
        activation: activation === null ? null : { activationId: activation.activationId, version: activation.version },
        deliveries: activation === null ? 0 : applicationsByActivation.get(activation.activationId) ?? 0,
        followUpOpportunities: activation === null ? 0 : opportunitiesByActivation.get(activation.activationId) ?? 0,
        gaps,
        drillMarker: provenanceEntry?.testMarked === true,
        sourceSummary: provenanceEntry === null
          ? 'trajectory:pain_events'
          : `trajectory:${provenanceEntry.rolloutIdentity}${provenanceEntry.testMarked ? '+test-fixture' : ''}`,
      });
    }
  }

  const snapshot: HandoffSnapshot = { schemaVersion: 'pd.datasetHandoff.v1', workspace: workspaceDir, generatedAt, rows };
  // Self-check: the builder's own output must satisfy the consumer contract.
  const problems = validateHandoffSnapshot(snapshot);
  if (problems.length > 0) {
    // Never ship a mapping that fails its own consumer invariants (rc-9):
    // degrade to an empty snapshot with the problems recorded in the summary.
    return { ...snapshot, rows: [], generatedAt: `${generatedAt}#handoff_invalid:${problems.length}` };
  }
  return snapshot;
}

export function buildDatasetHandoffSnapshot(workspaceDir: string, now: Date = new Date()): HandoffSnapshot {
  const trajectory = openReadonly(resolveTrajectoryDbPath(workspaceDir));
  const state = openReadonly(resolveStateDbPath(workspaceDir));
  try {
    return assemble({ workspaceDir, trajectory, state, generatedAt: now.toISOString() });
  } finally {
    try { trajectory?.close(); } catch { /* readonly — best effort */ }
    try { state?.close(); } catch { /* readonly — best effort */ }
  }
}
