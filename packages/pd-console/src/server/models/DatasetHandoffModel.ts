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
import type { SqliteConnection } from '@principles/core/runtime';

interface ActivationLink {
  activationId: string;
  version: number;
  deactivated: number;
}

interface Outcome {
  artifactId: string;
  principleId: string | null;
  approvalStatus: string | null;
  activations: readonly (ActivationLink & {deliveries: number; followUpOpportunities: number})[];
}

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
  readonly candidates: readonly {
    candidateId: string;
    artifactId: string;
    approvalStatus: string | null;
    principleId: string | null;
    outcomes: readonly Outcome[];
    activation: ActivationLink | null;
    deliveries: number;
    followUpOpportunities: number;
  }[];
  /** Singular fields are populated only for unambiguous single-candidate chains. */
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
    if (row.candidateId !== null && !row.candidates.some(c => c.outcomes.length > 1) && row.approvalStatus === null && !row.gaps.includes('approval_missing')) {
      problems.push({ code: 'missing_item', detail: `${row.canonicalPainId}: candidate without approval and no recorded gap` });
    }
    for (const candidate of row.candidates) {
      for (const outcome of candidate.outcomes) {
        if (outcome.activations.length && !outcome.principleId) {
          problems.push({code:'missing_item', detail:`${row.canonicalPainId}: unbound activated product`});
        }
      }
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
  readonly stateConnection?: SqliteConnection;
}

function assemble(input: AssembleInput): HandoffSnapshot {
  const { workspaceDir, trajectory, state, generatedAt } = input;
  if (trajectory === null || !tableExists(trajectory, 'pain_events')) {
    return { schemaVersion: 'pd.datasetHandoff.v1', workspace: workspaceDir, generatedAt, rows: [] };
  }

  // 1. One row per canonical pain (host-native identity stays the join key).
  const pains = trajectory
    .prepare('SELECT session_id, canonical_pain_id, host_kind, created_at, runtime_task_id FROM pain_events WHERE canonical_pain_id IS NOT NULL')
    .all();

  // 2. Admission markers (index by canonical pain).
  const admissionRollout = new Map<string, string>();
  const admissions = new Map<string, { logicalObservationKey: string; admittedAt: string }>();
  if (tableExists(trajectory, 'governance_signal_admissions')) {
    const rows: unknown = trajectory
      .prepare("SELECT host_kind, rollout_identity, canonical_pain_id, logical_observation_key, updated_at, created_at FROM governance_signal_admissions WHERE decision IN ('admitted','inbox_approved') AND canonical_pain_id IS NOT NULL")
      .all();
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const painId = str(row.canonical_pain_id);
        const key = str(row.logical_observation_key);
        if (painId === null || key === null) continue;
        const identity = JSON.stringify([row.host_kind, painId]);
        if (str(row.rollout_identity)) admissionRollout.set(identity, String(row.rollout_identity));
        admissions.set(identity, { logicalObservationKey: key, admittedAt: str(row.updated_at) ?? str(row.created_at) ?? '' });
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
        if (rollout === null) continue;
        provenance.set(JSON.stringify([row.host_kind, rollout]), { rolloutIdentity: rollout, ordered: num(row.ordered_n), unordered: num(row.unordered_n), testMarked: num(row.test_n) > 0 });
      }
    }
  }
  const hostVersionByRollout = new Map<string, string>();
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
          if (session !== null && version !== null) hostVersionByRollout.set(JSON.stringify([row.host_kind, session]), version);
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
  const painByRuntimeTask = new Map<string,string>();
  for (const pain of pains) {
    if (!isRecord(pain)) continue;
    const task = str(pain.runtime_task_id);
    const id = str(pain.canonical_pain_id);
    if (task && id) painByRuntimeTask.set(task,id);
  }
  const seedByTask = new Map<string, string>();
  const candidatesByTask = new Map<string, string[]>();
  const artifactByCandidate = new Map<string, string>();
  let approvalByCandidate: Map<string, string> = new Map();
  const activationsByArtifact = new Map<string, ActivationLink[]>();
  const productsByCandidate = new Map<string, Map<string, string | null>>();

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
      const rows: unknown = state.prepare(`SELECT task_id, status, input_ref, task_kind,
          CASE WHEN json_valid(diagnostic_json) THEN json_extract(diagnostic_json, '$.sourcePainId') END AS pain_id,
          CASE WHEN json_valid(diagnostic_json) THEN json_extract(diagnostic_json, '$.candidateId') END AS candidate_id
          FROM tasks ORDER BY task_id`).all();
      if (Array.isArray(rows)) {
        const parents = new Map<string, string>();
        for (const task of rows) {
          if (!isRecord(task) || task.task_kind !== 'diagnostician') continue;
          const id = str(task.task_id);
          if (!id) continue;
          const pain = painByRuntimeTask.get(id) ?? str(task.pain_id) ?? str(task.input_ref);
          if (pain) parents.set(id, pain);
        }
        for (const row of rows) {
          if (!isRecord(row)) continue;
          const taskId = str(row.task_id);
          if (!taskId) continue;
          const fromRuntime = painByRuntimeTask.get(taskId);
          const fromSeed = str(row.pain_id);
          if (fromRuntime && fromSeed && fromRuntime !== fromSeed) throw new Error('handoff_task_source_conflict');
          const parent = ['diag_rootcause','diag_distiller','diag_router'].includes(str(row.task_kind) ?? '') ? parents.get(str(row.input_ref) ?? '') : undefined;
          const painId = fromSeed ?? fromRuntime ?? parent ?? str(row.input_ref);
          if (!painId) continue;
          const seed = str(row.candidate_id);
          if (row.task_kind === 'dreamer' && seed !== null) seedByTask.set(taskId, seed);
          const list = tasksByPain.get(painId) ?? [];
          list.push({ taskId, status: str(row.status) ?? 'unknown', attempts: attemptsByTask.get(taskId) ?? 0 });
          tasksByPain.set(painId, list);
        }
      }
    }
    if (tableExists(state, 'approvals')) {
      const rows: unknown = state.prepare('SELECT approval_id, artifact_id, status FROM approvals ORDER BY requested_at, approval_id').all();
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
      const rows: unknown = state.prepare('SELECT activation_id, artifact_id, deactivated_at FROM activations ORDER BY activated_at, activation_id').all();
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (isRecord(row)) {
            const activation = str(row.activation_id);
            const artifact = str(row.artifact_id);
            if (activation !== null && artifact !== null) {
              const list = activationsByArtifact.get(artifact) ?? [];
              activationsByArtifact.set(artifact, list);
              list.push({ activationId: activation, version: versionByActivation.get(activation) ?? 1, deactivated: row.deactivated_at === null ? 0 : 1 });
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
    // The final rule/principle artifact, not the recommendation that seeded
    // Dreamer, owns the review and activation. Follow the persisted sourceTrace.
    if (tableExists(state, 'pi_artifacts') && tableExists(state, 'principles')) {
      const products = state.prepare(`SELECT d.source_task_id AS task, p.artifact_id, l.id AS principle
        FROM pi_artifacts p JOIN pi_artifacts d
          ON d.artifact_id = CASE WHEN json_valid(p.content_json)
            THEN json_extract(p.content_json,'$.sourceTrace.dreamerArtifactId') END
        LEFT JOIN principles l ON l.id = p.source_principle_id
        WHERE p.artifact_kind IN ('principle','rule') ORDER BY p.artifact_id`).all();
      for (const product of products) {
        if (!isRecord(product)) continue;
        const candidate = seedByTask.get(str(product.task) ?? '');
        const artifact = str(product.artifact_id);
        if (!candidate || !artifact) continue;
        const links = productsByCandidate.get(candidate) ?? new Map<string,string | null>();
        links.set(artifact, str(product.principle));
        productsByCandidate.set(candidate, links);
      }
    }
    if (tableExists(state, 'principle_candidates')) {
      const rows: unknown = state.prepare(`SELECT pc.candidate_id, pc.artifact_id, pc.task_id FROM principle_candidates pc
        JOIN artifacts a ON a.artifact_id=pc.artifact_id AND a.task_id=pc.task_id AND a.run_id=pc.source_run_id
        JOIN runs r ON r.run_id=pc.source_run_id AND r.task_id=pc.task_id ORDER BY pc.candidate_id`).all();
      if (Array.isArray(rows)) {

        for (const row of rows) {
          if (isRecord(row)) {
            const candidate = str(row.candidate_id);
            const artifact = str(row.artifact_id);
            const task = str(row.task_id);
            if (candidate === null || artifact === null || task === null) continue;
            artifactByCandidate.set(candidate, artifact);
            const ids = candidatesByTask.get(task) ?? [];
            ids.push(candidate);
            candidatesByTask.set(task, ids);
          }
        }
      }
    }
  }

  // 5. Principle ownership lives in the LEDGER: a bound candidate names its
  //    principle (ruleCandidateBindings latest revision, action 'bind'). An
  //    unreadable/empty ledger leaves the principle null — the row records a
  //    gap instead of inventing the link.
  try {
    const { ledger } = readLedgerState(path.join(workspaceDir, '.state'), input.stateConnection);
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
      const identity = JSON.stringify([pain.host_kind, canonicalPainId]);
      const admission = admissions.get(identity) ?? null;
      const rollout = admissionRollout.get(identity) ?? null;
      const provenanceEntry = rollout !== null ? provenance.get(JSON.stringify([pain.host_kind, rollout])) ?? null : null;
      const tasks = tasksByPain.get(canonicalPainId) ?? [];
      const gaps: string[] = [];
      if (!tasks.length) gaps.push('task_missing');
      if (admission && !provenanceEntry) gaps.push('trajectory_missing');
      const ids = new Set<string>();
      for (const task of tasks) {
        const seed = seedByTask.get(task.taskId);
        if (seed) ids.add(seed);
        for (const id of candidatesByTask.get(task.taskId) ?? []) ids.add(id);
      }
      const candidates: HandoffRow['candidates'][number][] = [];
      for (const id of [...ids].sort()) {
        const artifactId = artifactByCandidate.get(id);
        if (!artifactId) { gaps.push('candidate_unresolved'); continue; }
        const products = new Map(productsByCandidate.get(id));
        if (!products.size || approvalByCandidate.has(artifactId) || activationsByArtifact.has(artifactId)) {
          products.set(artifactId, principleByCandidate.get(id) ?? null);
        }
        const outcomes: Outcome[] = [];
        for (const [product, principle] of products) {
          const activations = (activationsByArtifact.get(product) ?? []).map(link => ({
            ...link,
            deliveries: applicationsByActivation.get(link.activationId) ?? 0,
            followUpOpportunities: opportunitiesByActivation.get(link.activationId) ?? 0,
          }));
          const approvalStatus = approvalByCandidate.get(product) ?? null;
          if (!approvalStatus) gaps.push('approval_missing');
          if (activations.length && !principle) gaps.push('principle_missing');
          outcomes.push({artifactId:product, principleId:principle, approvalStatus, activations});
        }
        const activations = outcomes.flatMap(o => o.activations);
        const principles = new Set(outcomes.map(o => o.principleId).filter(Boolean));
        candidates.push({candidateId:id, artifactId, outcomes,
          approvalStatus: outcomes.length === 1 ? outcomes[0]?.approvalStatus ?? null : null,
          principleId: principleByCandidate.get(id) ?? (principles.size === 1 ? [...principles][0] ?? null : null),
          activation: activations.length === 1 ? activations[0] ?? null : null,
          deliveries: activations.reduce((sum,a) => sum + a.deliveries,0),
          followUpOpportunities: activations.reduce((sum,a) => sum + a.followUpOpportunities,0)});
      }
      if (!candidates.length) gaps.push('candidate_missing');
      if (candidates.length > 1) gaps.push('candidate_ambiguous');
      const only = candidates.length === 1 ? candidates[0] : null;
      const activation = only?.activation ?? null;
      rows.push({
        canonicalPainId,
        hostKind: str(pain.host_kind) ?? 'unknown',
        hostVersion: hostVersionByRollout.get(JSON.stringify([pain.host_kind, pain.session_id])) ?? null,
        trajectory: provenanceEntry === null ? null : {
          rolloutIdentity: provenanceEntry.rolloutIdentity,
          orderedObservations: provenanceEntry.ordered,
          unorderedObservations: provenanceEntry.unordered,
        },
        firstVisibleAt: str(pain.created_at) ?? generatedAt,
        admittedCorrection: admission,
        tasks,
        candidates,
        candidateId: only?.candidateId ?? null,
        approvalStatus: only?.approvalStatus ?? null,
        principleId: only?.principleId ?? null,
        activation: activation === null ? null : { activationId: activation.activationId, version: activation.version },
        deliveries: candidates.reduce((sum,c) => sum + c.deliveries,0),
        followUpOpportunities: candidates.reduce((sum,c) => sum + c.followUpOpportunities,0),
        gaps: [...new Set(gaps)],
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

/** Borrow the exporter's already-pinned read transactions; never reopen or close them. */
export function buildDatasetHandoffSnapshotFromTransactions(
  workspaceDir: string,
  connections: { trajectory: Database.Database; stateConnection: SqliteConnection },
  now: Date = new Date(),
): HandoffSnapshot {
  const { trajectory, stateConnection } = connections;
  const state = stateConnection.getDb();
  if (!trajectory.inTransaction || !state.inTransaction) {
    throw new Error('handoff_requires_read_transactions');
  }
  return assemble({ workspaceDir, trajectory, state, stateConnection, generatedAt: now.toISOString() });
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
