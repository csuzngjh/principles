/**
 * Ledger-aware activation identity resolution (Phase 3 Option A′ — I2+I3).
 *
 * Owner review of PR #1856 (P1 × 3): the UUID-shape-only boundary shipped in
 * I3 refused artifacts that carry no stamped identity, while the production
 * chain (ScribeRunner) did not stamp one yet — the new gate cut the live
 * production chain and the E2E "passed" only because the test stamped a
 * synthetic identity by hand. This module implements the missing half of the
 * ADR (§6 Phase 1): the identity is resolved against the LEDGER, either
 *
 *   1. `direct` — the artifact's `source_principle_id` when it is a
 *      ledger-shaped UUID **and** the ledger actually contains that principle
 *      (shape alone never proves membership), or
 *   2. `candidate_lineage` — the structural chain scribe → dreamer artifact →
 *      dreamer task seed (`candidateId`) → ledger principle(s) derived from
 *      that candidate. Ambiguity (0 or >1 ledger matches) stays unresolved —
 *      never guessed.
 *
 * This is the activation-boundary counterpart of PRI-768 v5 F4's
 * `resolveLedgerPrincipleId` (pd-console), which until now only ran AFTER the
 * activation commit as a non-fatal ledger upgrade.
 */
import { resolveArtifactCandidateIdentity, readCandidateIdentityReceipt } from '../internalization/candidate-identity.js';
import { resolvePdPath } from '../store/storage-paths.js';
import { PrincipleTreeLedgerAdapter, validateCandidateIdentityReceipt, type CandidatePrincipleIdentityResolution } from '../adapter/principle-tree-ledger-adapter.js';
import type { SqliteConnection } from '../store/sqlite-connection.js';
import type { PIArtifactSnapshot, ShadowOwnerDecisionInput } from './activation-types.js';
import { resolveActivationPrincipleId } from './low-risk-writers.js';

/** The subset of PrincipleTreeLedgerAdapter the boundary needs. */
export interface LedgerIdentityChecker {
  /**
   * PRI-915: whether the ledger backing store is readable right now. When
   * `false`, the membership answers below collapse to an empty ledger, so a
   * `false`/`[]` result means "cannot read" — never data drift.
   */
  resolveForCandidate?: (candidateId: string) => Promise<CandidatePrincipleIdentityResolution>;
  resolveCandidatePrincipleIdentity?: (candidateId: string, candidateKind: unknown) => CandidatePrincipleIdentityResolution;
  isAvailable(): boolean;
  hasPrinciple(principleId: string): boolean;
  listForCandidate(candidateId: string): { id: string }[];
}

/** Holds the current source, evidence, and principle authority until the durable write settles. */
export interface MachineSourceRuleDecisionAuthority {
  withVerifiedArtifact<T>(artifact: PIArtifactSnapshot, write: () => T, resumeInitial?: ShadowOwnerDecisionInput['resumeInitialMachineShadow']): T | null;
}

export interface LedgerIdentityLookupDeps {
  ledger: LedgerIdentityChecker;
  machineSourceDecisionAuthority?: MachineSourceRuleDecisionAuthority;
  getCandidateKind?: (candidateId: string) => unknown | Promise<unknown>;
  getArtifactById: (artifactId: string) => Promise<PIArtifactSnapshot | null>;
  /**
   * Read one task's diagnostic_json. May be sync or async (hosts back it with
   * either raw SQLite reads or RuntimeStateManager.getTask). Optional: when
   * absent the resolver falls back to deriving the candidateId from the
   * dreamer task id spelling (`dreamer-<candidateId>-<channel>`, PRI-720
   * bridge naming).
   */
  getTaskDiagnosticJson?: (taskId: string) => string | null | Promise<string | null>;
  /**
   * Optional internal authority: reconstruct the exact source and principle
   * revision and run an independently backed quality check against the
   * current artifact and source authorization. Never an input from a model,
   * CLI parameter or Owner-approval impersonation. Absence retains refusal.
   * The same authority must be present for approval completion and use.
   */
  readVerifiedSourceRuleIdentity?: (
    candidateId: string,
    artifact: PIArtifactSnapshot,
  ) => Promise<CandidatePrincipleIdentityResolution>;
}

/** Compose the current reader and write authority from the SAME local connection. */
export type WorkspaceMachineSourceRuleComposition = (connection:SqliteConnection) => Pick<
  LedgerIdentityLookupDeps,'readVerifiedSourceRuleIdentity'|'machineSourceDecisionAuthority'
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Reuse the same workspace and persisted facts for queue, Owner decision, and completion. */
export function makeWorkspaceLedgerIdentityDeps(input: {
  workspaceDir: string;
  connection: SqliteConnection;
  getArtifactById: LedgerIdentityLookupDeps['getArtifactById'];
  readVerifiedSourceRuleIdentity?: LedgerIdentityLookupDeps['readVerifiedSourceRuleIdentity'];
  machineSourceDecisionAuthority?: MachineSourceRuleDecisionAuthority;
}): LedgerIdentityLookupDeps {
  const { workspaceDir, connection, getArtifactById, readVerifiedSourceRuleIdentity, machineSourceDecisionAuthority } = input;
  return {
    ledger: new PrincipleTreeLedgerAdapter({ stateDir: resolvePdPath(workspaceDir, 'STATE_DIR') }),
    getCandidateKind: (candidateId: string): unknown => {
      const row: unknown = connection.getDb().prepare('SELECT recommendation_kind FROM principle_candidates WHERE candidate_id = ?').get(candidateId);
      return isRecord(row) ? row.recommendation_kind : undefined;
    },
    getArtifactById,
    getTaskDiagnosticJson: (taskId: string): string | null => {
      try {
        const row: unknown = connection.getDb().prepare('SELECT diagnostic_json FROM tasks WHERE task_id = ?').get(taskId);
        return isRecord(row) && typeof row.diagnostic_json === 'string' ? row.diagnostic_json : null;
      } catch { return null; }
    },
    ...(readVerifiedSourceRuleIdentity === undefined ? {} : { readVerifiedSourceRuleIdentity }),
    ...(machineSourceDecisionAuthority === undefined ? {} : { machineSourceDecisionAuthority }),
  };
}

export type LedgerActivationResolution =
  | { status: 'resolved'; principleId: string; how: 'direct_validated' | 'candidate_lineage' }
  | { status: 'unresolved'; reason: string };

/** A durable machine receipt cannot be treated as legacy if its envelope stamp is edited. */
export function hasRecordedMachineSourceRuleReceipt(connection:SqliteConnection,artifactId:string):boolean {
  const db=connection.getDb();
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_rule_review_receipts'").get()!==undefined
    && db.prepare('SELECT 1 FROM source_rule_review_receipts WHERE artifact_id=?').get(artifactId)!==undefined;
}

/** A machine identity claim must never inherit the older direct-UUID fallback. */
export function hasMachineSourceIdentityReceipt(contentJson: string): boolean {
  const receipt = readCandidateIdentityReceipt(contentJson);
  return isRecord(receipt) && receipt.basis === 'source_declared_relation';
}

const DREAMER_TASK_PREFIX = 'dreamer-';

/** Candidate id embedded in a dreamer task id ("dreamer-<uuid>-<channel>"). */
export function candidateIdFromDreamerTaskId(taskId: string | null | undefined): string | null {
  if (!taskId || !taskId.startsWith(DREAMER_TASK_PREFIX)) return null;
  const withoutPrefix = taskId.slice(DREAMER_TASK_PREFIX.length);
  const lastDash = withoutPrefix.lastIndexOf('-');
  if (lastDash <= 0) return null;
  const candidateId = withoutPrefix.slice(0, lastDash);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidateId)
    ? candidateId
    : null;
}

/** The authoritative dreamer artifact reference: content sourceTrace first, lineage fallback. */
export function readDreamerArtifactId(artifact: PIArtifactSnapshot): string | null {
  try {
    const parsed: unknown = JSON.parse(artifact.contentJson);
    if (isRecord(parsed) && Object.hasOwn(parsed, 'sourceTrace')) {
      const trace = Reflect.get(parsed, 'sourceTrace');
      if (isRecord(trace) && Object.hasOwn(trace, 'dreamerArtifactId')) {
        const id = Reflect.get(trace, 'dreamerArtifactId');
        if (typeof id === 'string' && id.trim() !== '') return id;
      }
    }
  } catch {
    // contentJson is untrusted; lineage fallback below still applies.
  }
  const lineage = artifact.lineageArtifactIds ?? [];
  const dreamer = lineage.find((id) => typeof id === 'string' && id.includes('-dreamer-'));
  return dreamer ?? null;
}

/**
 * Same dreamer reference, for callers that hold the content/lineage columns
 * directly (the approval gate reads rows, not `PIArtifactSnapshot` objects).
 * Delegates to the single parser above so both paths can never drift.
 */
export function readDreamerArtifactIdFromParts(
  contentJson: string,
  lineageArtifactIds: readonly string[] = [],
): string | null {
  return readDreamerArtifactId({
    artifactId: '',
    artifactKind: 'principle',
    sourceTaskId: '',
    sourcePrincipleId: undefined,
    sourceRuleId: undefined,
    lineageArtifactIds: [...lineageArtifactIds],
    validationStatus: 'pending',
    contentJson,
    createdAt: '',
    updatedAt: '',
  });
}

/**
 * Read the candidate id carried at the top level of a dreamer task seed's
 * diagnostic_json (written by intake-to-internalization-bridge). Shared by the
 * activation boundary and the scribe's chain stamping.
 */
export function candidateIdFromDreamerSeed(diagnosticJson: string | null | undefined): string | null {
  if (!diagnosticJson) return null;
  try {
    const parsed: unknown = JSON.parse(diagnosticJson);
    if (isRecord(parsed) && Object.hasOwn(parsed, 'candidateId')) {
      const value = Reflect.get(parsed, 'candidateId');
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    }
  } catch {
    // Malformed seed JSON — fall back to the task-id derivation.
  }
  return null;
}

/**
 * Resolve the ledger principle identity for an activation artifact.
 *
 * Order: ledger availability → direct UUID (ledger-validated) → candidate
 * lineage. Direct ids that fail ledger membership do NOT fall through to the
 * lineage — a stamped id that a READABLE ledger does not know is data drift
 * and must surface as such. An UNREADABLE ledger is not drift: it is
 * reported as `ledger_unavailable` so the caller can retry after repair
 * (PRI-915) instead of misattributing a transient outage.
 */
export async function resolveLedgerActivationId(
  artifact: PIArtifactSnapshot,
  deps: LedgerIdentityLookupDeps,
): Promise<LedgerActivationResolution> {
  const direct = resolveActivationPrincipleId(artifact);
  const { resolveCandidatePrincipleIdentity } = deps.ledger;
  const { getCandidateKind } = deps;
  // P1-3: the candidate's persisted kind decides its identity family. A
  // candidate kind rejected as a delivery channel is fixed in the ledger
  // adapter (lineage is the authority for prompt/implementation/defer), not
  // here — the ARTIFACT kind is not the same fact (a 'principle' candidate can
  // publish a 'rule' artifact for code enforcement).
  const resolveForCandidate = deps.ledger.resolveForCandidate ?? (resolveCandidatePrincipleIdentity && getCandidateKind
    ? async (id: string) => resolveCandidatePrincipleIdentity.call(deps.ledger, id, await getCandidateKind(id))
    : undefined);
  if (hasMachineSourceIdentityReceipt(artifact.contentJson) && (!resolveForCandidate || !deps.readVerifiedSourceRuleIdentity)) {
    return { status: 'unresolved', reason: 'source_association_authority_missing' };
  }
  if (resolveForCandidate) {
    if (!deps.ledger.isAvailable()) return { status: 'unresolved', reason: 'ledger_unavailable' };
    if (direct && !deps.ledger.hasPrinciple(direct)) return { status: 'unresolved', reason: `principle_not_in_ledger: ${direct}` };
    const receipt = readCandidateIdentityReceipt(artifact.contentJson);
    const current = await resolveArtifactCandidateIdentity(artifact, {
      ...deps,
      ledger: { resolveForCandidate: async (candidateId) => {
        const ordinary = await resolveForCandidate(candidateId);
        if (ordinary.status !== 'unresolved' || ordinary.reason !== 'missing'
          || artifact.artifactKind !== 'rule' || !deps.readVerifiedSourceRuleIdentity
          || !isRecord(receipt) || receipt.basis !== 'source_declared_relation' || receipt.candidateId !== candidateId) return ordinary;
        try {
          const verified = await deps.readVerifiedSourceRuleIdentity(candidateId, artifact);
          if (verified.status === 'resolved' && verified.basis === 'source_declared_relation'
            && verified.candidateId === candidateId && deps.ledger.hasPrinciple(verified.principleId)
            && validateCandidateIdentityReceipt(receipt, verified)) return verified;
        } catch { /* A missing or damaged proof cannot authorize a rule identity. */ }
        return ordinary;
      } },
    });
    // Pre-receipt prompt artifacts may have only their system-written Ledger column.
    // Keep that established authority; rule artifacts and binding receipts never use it.
    if (current.status === 'unresolved' && current.reason === 'candidate_missing'
      && artifact.artifactKind === 'principle' && direct && receipt === undefined) {
      return { status: 'resolved', principleId: direct, how: 'direct_validated' };
    }
    if (current.status !== 'resolved') return current;
    if (direct && direct !== current.principleId) return { status: 'unresolved', reason: 'conflicting_authorities' };
    if ((receipt !== undefined || current.basis === 'owner_rule_binding' || current.basis === 'source_declared_relation')
      && !validateCandidateIdentityReceipt(receipt, current)) {
      return { status: 'unresolved', reason: 'identity_receipt_stale_or_missing' };
    }
    return { status: 'resolved', principleId: current.principleId, how: direct ? 'direct_validated' : 'candidate_lineage' };
  }

  if (direct) {
    if (!deps.ledger.isAvailable()) {
      return {
        status: 'unresolved',
        reason: `ledger_unavailable: principle ledger cannot be read; membership of ${direct} is not decidable`,
      };
    }
    if (deps.ledger.hasPrinciple(direct)) {
      return { status: 'resolved', principleId: direct, how: 'direct_validated' };
    }
    return { status: 'unresolved', reason: `principle_not_in_ledger: ${direct}` };
  }

  const dreamerArtifactId = readDreamerArtifactId(artifact);
  if (!dreamerArtifactId) {
    return { status: 'unresolved', reason: 'no_principle_id_in_artifact: artifact has no identity and no dreamer lineage' };
  }

  const dreamerArtifact = await deps.getArtifactById(dreamerArtifactId);
  if (!dreamerArtifact) {
    return { status: 'unresolved', reason: `no_principle_id_in_artifact: dreamer artifact ${dreamerArtifactId} not found` };
  }

  // The dreamer TASK seed is the authoritative carrier of the candidate id;
  // the task-id spelling is only a fallback.
  let candidateId = candidateIdFromDreamerTaskId(dreamerArtifact.sourceTaskId);
  if (dreamerArtifact.sourceTaskId && deps.getTaskDiagnosticJson) {
    const fromSeed = candidateIdFromDreamerSeed(await deps.getTaskDiagnosticJson(dreamerArtifact.sourceTaskId));
    if (fromSeed) candidateId = fromSeed;
  }
  if (!candidateId) {
    return { status: 'unresolved', reason: 'no_principle_id_in_artifact: dreamer lineage carries no candidate id' };
  }

  if (!deps.ledger.isAvailable()) {
    return {
      status: 'unresolved',
      reason: 'ledger_unavailable: principle ledger cannot be read; candidate lineage is not decidable',
    };
  }
  const matches = deps.ledger.listForCandidate(candidateId);
  if (matches.length === 1) {
    const [entry] = matches;
    if (entry) return { status: 'resolved', principleId: entry.id, how: 'candidate_lineage' };
  }
  if (matches.length === 0) {
    return { status: 'unresolved', reason: `no_principle_id_in_artifact: ledger has no principle derived from candidate ${candidateId}` };
  }
  return { status: 'unresolved', reason: `no_principle_id_in_artifact: candidate ${candidateId} maps to ${matches.length} ledger principles; refusing to guess` };
}
