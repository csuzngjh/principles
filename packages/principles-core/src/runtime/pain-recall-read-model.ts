/**
 * Pain Recall read model — SPEC-PD-PAIN-RECALL-CLI-001.
 *
 * Resolves a canonical ledger principle to its verifiably-associated
 * historical pains through the two authoritative edges only:
 *
 *   1. `Principle.reuseEvidence[]` — carries a REAL `painId` (validated at
 *      the ledger write boundary, appendReuseEvidence);
 *   2. `Principle.derivedFromPainIds[]` — stores CANDIDATE ids despite its
 *      legacy pain-oriented name (see PainChainReadModel's linkage note);
 *      the pain resolves through candidate → task → `tasks.input_ref`
 *      (fallback: the `diagnosis_<painId>` task-id spelling).
 *
 * Anything not reachable through those edges is excluded and REPORTED
 * (unresolvedAssociations) — never guessed from text similarity, never
 * resolved through candidateId/taskId/artifactId masquerading as pain ids.
 *
 * Strictly read-only: the ledger through readLedgerFileState, trajectory.db
 * through openTrajectoryDbReadonly, state.db through RuntimeStateManager with
 * readonly:true + bootstrapIfMissing:false. Missing stays missing; unreadable
 * stays unreadable; neither is ever reported as an empty result.
 *
 * WAL safety (SPEC §6.1/§9.2; SPEC-PD-AGENT-CAPABILITY-API-001 v0.3 §10.3.1):
 * both production databases are persisted in WAL journal mode. Any readonly
 * open of a WAL database can touch workspace files — a quiet WAL gains
 * `-wal`/`-shm` sidecars, a missing `-shm` gets created, and an existing
 * `-shm` can be rewritten by WAL-index recovery (all reproduced 2026-10-28 on
 * better-sqlite3 13.0.3, which cannot open `file:` URIs, so SQLite's
 * immutable=1 zero-side-effect mode is unavailable). Therefore EVERY WAL-mode
 * database is read through a staged, fingerprint-verified snapshot in a
 * private temp directory; only rollback-journal databases keep the direct
 * readonly open, which creates nothing. The snapshot copies the main file
 * plus a non-empty `-wal` (the pair SQLite needs to recover un-checkpointed
 * commits; `-shm` is an index cache and is deliberately never copied — the
 * staged open regenerates it beside the copy).
 *
 * Snapshot acceptance contract (proved in stageWalSnapshot): the T1 re-check
 * is ordered main → wal → main, making the WAL fingerprint read the single
 * LINEARIZATION POINT. Acceptance means the staged bytes equal the real
 * database state at that instant: the wal read observes the wal directly,
 * and the bracketing main reads (equal to each other and to T0) pin the main
 * bytes across the whole window — under SQLite-only writes the main file's
 * byte-image cannot return to a previous value (monotonic change counter),
 * so a bracketed main equal on both ends was unchanged in between. Any write
 * completing before the linearization point is therefore caught (a commit
 * changes the wal; a checkpoint changes main and is visible at one of the
 * bracketing reads), and the trailing main re-read additionally rejects a
 * checkpoint landing between the wal read and the protocol's end. An ABA
 * rewrite (commit → checkpoint → wal delete → main bytes back at T0) cannot
 * produce a stale acceptance: a commit surviving to the linearization point
 * moved the main bytes and is rejected; bytes genuinely ending at the T0
 * state mean the staged copy IS the current state, so returning it is
 * correct. Writes after the linearization point (an un-checkpointed commit
 * landing in the trailing window) are post-linearization events — a correct
 * point-in-time read, not staleness. "Always latest at return time" would
 * require writer coordination, which no available mechanism provides
 * honestly (see the implementation report's option analysis A–D).
 */
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { readLedgerFileState } from '../principle-tree-ledger.js';
import { openTrajectoryDbReadonly } from '../trajectory-store.js';
import { RuntimeStateManager } from './store/runtime-state-manager.js';
import { painRecallSnapshotTestHooks, type SnapshotStatsLike } from './pain-recall-snapshot-hooks.js';
import {
  denyAllSourceMaterialAuthorization,
  filterEvidenceByAuthorization,
  isOwnerManualCorrectionEvidence,
  isOwnerExplicitStatementReason,
  type SourceMaterialAuthorizationPort,
  type SourceMaterialHostKind,
} from './source-material-authorization.js';
import { resolveStateDbPath, resolveTrajectoryDbPath } from './store/storage-paths.js';

export const PAIN_RECALL_SCHEMA_VERSION = 'pd.pain-recall.v1';

export const PAIN_RECALL_DEFAULT_LIMIT = 3;
export const PAIN_RECALL_MIN_LIMIT = 1;
export const PAIN_RECALL_MAX_LIMIT = 10;

export type PainRecallStatus =
  | 'ok'
  | 'no_matches'
  | 'principle_not_found'
  | 'ambiguous_principle'
  | 'pain_not_found'
  | 'source_missing'
  | 'source_unreadable'
  | 'partial';

export type SourceAvailability = 'ok' | 'missing' | 'unreadable' | 'not_checked';

export type AssociationType = 'explicit_reuse' | 'derived_from' | 'multiple_paths';

export interface RecallEvidenceRef {
  kind: 'reuse_evidence' | 'candidate_lineage';
  candidateId: string;
  taskId?: string;
  decidedAt?: string;
  decisionId?: string;
}

export interface RecallAssociation {
  type: AssociationType;
  confidence: 'explicit' | 'lineage_verified';
  evidenceRefs: RecallEvidenceRef[];
}

export interface PainEventView {
  occurredAt: string | null;
  source: string | null;
  host: string;
  score: number | null;
  severity: string | null;
  reason: string | null;
  text: string | null;
  /** A verbatim owner statement is only reported via correctionEvidence; the
   * pain row itself never carries one, so this is structurally null. */
  rawStatement: null;
}

export interface DiagnosisView {
  diagnosisId: string;
  taskId: string;
  category: string;
  rootCause: string;
  supportingEvidence: readonly { sourceRef: string; note: string }[];
  confidence: number | null;
  isOriginalOwnerStatement: false;
}

export interface CorrectionEvidenceView {
  text: string;
  classification?: string;
  channel?: string;
  sessionId?: string;
  occurredAt?: string;
}

export type ItemAvailability = 'available' | 'not_recorded' | 'unreadable';

export interface RecallLineageHop {
  from: string;
  to: string;
  relation: string;
}

export interface PainRecallEntry {
  painId: string;
  association: RecallAssociation;
  pain: PainEventView;
  diagnoses: DiagnosisView[];
  correctionEvidence: CorrectionEvidenceView | null;
  availability: { painEvent: 'available'; diagnoses: ItemAvailability; correctionEvidence: ItemAvailability };
  lineage: RecallLineageHop[];
}

export interface PainRecallQuery {
  requestedPrincipleId: string;
  painId?: string;
  context?: string;
  /** Validated upstream: integer within [1, 10]. */
  limit: number;
}

/**
 * PRI-1283 R2: recall options. `sourceMaterialAuthorization` gates the
 * governance-sourced excerpts this read model returns (diagnoses evidence,
 * correction evidence, and the pain text of governance-admitted rows).
 * ABSENT = fail-closed (deny-all): returning consent-gated excerpts without
 * an authorization check is the R2 gap. The gate only REDACTS the response —
 * durable cleanup of the persisted copies is the R3 sweep's job.
 */
export interface PrincipleIntentContractView {
  ownerIntent: string;
  targetBehavior: string;
  forbiddenBehavior: string;
  validationExpectation: string;
}

export interface PrincipleContractView {
  title: string | null;
  statement: string | null;
  rationale: string | null;
  applicability: readonly string[];
  antiPatterns: readonly string[];
  intentContract: PrincipleIntentContractView | null;
  ownerRequirementGaps: readonly string[];
}

export interface PainRecallOptions {
  readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
  /**
   * Opt-in Scribe contract lookup (`pi_artifacts` / `activations`) for
   * OD-A v2 capability disclosure. Default `false` so `pd-cli`'s frozen
   * `pd.pain-recall.v1` JSON output stays byte-identical.
   */
  readonly includePrincipleContract?: boolean;
}

export interface UnresolvedAssociation {
  painId?: string;
  candidateId?: string;
  reason: string;
}

export interface PainRecallResult {
  schemaVersion: string;
  status: PainRecallStatus;
  /** Sub-reason for pain_not_found: not_associated | pain_event_not_found. */
  statusDetail?: string;
  principle: {
    requestedId: string;
    canonicalId: string | null;
    identityStatus: 'resolved' | 'not_found' | 'ambiguous';
    text?: string;
  };
  /** Present only when `options.includePrincipleContract` is true. */
  principleContract?: PrincipleContractView | null;
  query: { limit: number; painId?: string; contextUsedForRanking: boolean; truncated: boolean };
  results: PainRecallEntry[];
  summary: { returned: number; availableCandidates: number; truncated: boolean };
  sources: { ledger: SourceAvailability; trajectoryDb: SourceAvailability; stateDb: SourceAvailability };
  unresolvedAssociations: UnresolvedAssociation[];
}

// ── Internal edge model ──────────────────────────────────────────────────────

interface RawEdge {
  painId: string;
  explicit: boolean;
  ref: RecallEvidenceRef;
}

interface MergedEdge {
  painId: string;
  refs: RecallEvidenceRef[];
  explicit: boolean;
}

function emptyResult(input: {
  query: PainRecallQuery;
  status: PainRecallStatus;
  sources: PainRecallResult['sources'];
  overwrites?: Partial<PainRecallResult>;
}): PainRecallResult {
  const { query, status } = input;
  return {
    schemaVersion: PAIN_RECALL_SCHEMA_VERSION,
    status,
    principle: { requestedId: query.requestedPrincipleId, canonicalId: null, identityStatus: 'not_found' },
    query: {
      limit: query.limit,
      ...(query.painId !== undefined ? { painId: query.painId } : {}),
      contextUsedForRanking: false,
      truncated: false,
    },
    results: [],
    summary: { returned: 0, availableCandidates: 0, truncated: false },
    sources: input.sources,
    unresolvedAssociations: [],
    ...input.overwrites,
  };
}

// ── Deterministic local ranking (no model, no network) ───────────────────────

/** Latin/digit runs plus individual Han characters — deterministic, locale-free. */
function tokenize(text: string): string[] {
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const han = text.match(/\p{Script=Han}/gu) ?? [];
  return [...tokens, ...han];
}

function contextOverlapScore(contextTokens: ReadonlySet<string>, doc: string): number {
  if (contextTokens.size === 0) return 0;
  const docTokens = new Set(tokenize(doc));
  let score = 0;
  for (const token of contextTokens) {
    if (docTokens.has(token)) score += 1;
  }
  return score;
}

// ── Row guards (rc-1/rc-4: every DB/ledger value is guarded before use) ──────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownString(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeParseRecord(json: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractTrimmedStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0) out.push(trimmed);
    } else if (isRecord(item)) {
      const text = ownString(item, 'description') ?? ownString(item, 'gap') ?? ownString(item, 'summary');
      if (text !== null && text.trim().length > 0) out.push(text.trim());
    }
  }
  return out;
}

/**
 * Strictly read-only lookup of the Scribe-authored principle contract
 * (`principleDraft` + `intentContract` + `ownerRequirementGaps`) on the
 * already-staged read-only `state.db` connection. Never throws; returns null
 * when no validated principle artifact exists or cannot be parsed.
 */
function readPrincipleContract(manager: RuntimeStateManager, canonicalId: string): PrincipleContractView | null {
  try {
    const db = manager.connection.getDb();
    let row: unknown = null;
    try {
      row = db.prepare(`
        SELECT a.content_json
        FROM activations act
        JOIN pi_artifacts a ON a.artifact_id = act.artifact_id
        WHERE act.channel = 'prompt'
          AND act.action = 'prompt_activate'
          AND act.deactivated_at IS NULL
          AND a.artifact_kind = 'principle'
          AND a.validation_status = 'validated'
          AND (a.source_principle_id = ? OR act.target_ref = ?)
        ORDER BY act.activated_at DESC
        LIMIT 1
      `).get(canonicalId, `ledger://${canonicalId}`);
    } catch {
      row = null;
    }
    if (!isRecord(row) || ownString(row, 'content_json') === null) {
      row = db.prepare(`
        SELECT content_json
        FROM pi_artifacts
        WHERE artifact_kind = 'principle'
          AND validation_status = 'validated'
          AND source_principle_id = ?
        ORDER BY updated_at DESC, created_at DESC
        LIMIT 1
      `).get(canonicalId);
    }
    if (!isRecord(row)) return null;
    const rawContent = ownString(row, 'content_json');
    if (rawContent === null) return null;
    const parsed = safeParseRecord(rawContent);
    if (parsed === null) return null;

    const draft = isRecord(parsed.principleDraft) ? parsed.principleDraft : null;
    const title = draft !== null ? ownString(draft, 'title') : null;
    const statement = (draft !== null ? ownString(draft, 'statement') : null) ?? ownString(parsed, 'text');
    const rationale = draft !== null ? ownString(draft, 'rationale') : null;
    const applicability = draft !== null ? extractTrimmedStrings(draft.applicability) : [];
    const antiPatterns = draft !== null ? extractTrimmedStrings(draft.antiPatterns) : [];

    const rawIntent = isRecord(parsed.intentContract)
      ? parsed.intentContract
      : (draft !== null && isRecord(draft.intentContract) ? draft.intentContract : null);
    let intentContract: PrincipleIntentContractView | null = null;
    if (rawIntent !== null) {
      const ownerIntent = ownString(rawIntent, 'ownerIntent');
      const targetBehavior = ownString(rawIntent, 'targetBehavior');
      const forbiddenBehavior = ownString(rawIntent, 'forbiddenBehavior');
      const validationExpectation = ownString(rawIntent, 'validationExpectation');
      if (
        ownerIntent !== null
        && targetBehavior !== null
        && forbiddenBehavior !== null
        && validationExpectation !== null
      ) {
        intentContract = {
          ownerIntent,
          targetBehavior,
          forbiddenBehavior,
          validationExpectation,
        };
      }
    }

    const ownerRequirementGaps = extractTrimmedStrings(
      parsed.ownerRequirementGaps ?? (draft !== null ? draft.ownerRequirementGaps : undefined),
    );

    if (
      title === null
      && statement === null
      && rationale === null
      && applicability.length === 0
      && antiPatterns.length === 0
      && intentContract === null
      && ownerRequirementGaps.length === 0
    ) {
      return null;
    }

    return {
      title,
      statement,
      rationale,
      applicability,
      antiPatterns,
      intentContract,
      ownerRequirementGaps,
    };
  } catch {
    return null;
  }
}

const DIAGNOSIS_TASK_PREFIX = 'diagnosis_';

/**
 * `tasks.input_ref` of a split-pipeline sub-run is the diagnosis task id
 * (`diagnosis_<painId>`), not the canonical pain id: split-diagnostician-runner
 * names the router task `diag_router-diagnosis_<painId>` and every sub-task's
 * input_ref points at its parent diagnosis task. Strip exactly ONE
 * `diagnosis_` prefix; ambiguous remainders stay unchanged (same rule as the
 * canonical retry pain id derivation in evidence-chain-contract.ts).
 */
function canonicalPainIdFromTaskRef(ref: string): string {
  if (!ref.startsWith(DIAGNOSIS_TASK_PREFIX)) return ref;
  const remainder = ref.slice(DIAGNOSIS_TASK_PREFIX.length);
  if (remainder.length === 0 || remainder.startsWith(DIAGNOSIS_TASK_PREFIX)) return ref;
  return remainder;
}

/**
 * True when state.db still holds the diagnosed pain even though trajectory.db
 * has no pain_events row. Unbound CLI registrations deliberately skip the
 * trajectory projection (SPEC-PD-PAIN-RECALL-CLI-001 §7.4), so their pain text
 * exists only in the `diagnosis_<painId>` task payload. Distinguishing this
 * shape from "no association at all" makes the empty result judgeable: the
 * association WAS verified, but its pain event was never persisted to
 * trajectory.db.
 */
async function stateDbHoldsPainDiagnosis(manager: RuntimeStateManager, painId: string): Promise<boolean> {
  try {
    const task = await manager.getTask(`${DIAGNOSIS_TASK_PREFIX}${painId}`);
    if (task === null || typeof task.diagnosticJson !== 'string') return false;
    const payload = safeParseRecord(task.diagnosticJson);
    return payload !== null && ownString(payload, 'sourcePainId') === painId;
  } catch {
    // A failed probe can only withhold the more specific reason; the
    // association stays unresolved either way, so no failure becomes success.
    return false;
  }
}

// ── WAL-aware readonly open planning (strict read-only contract) ────────────

type ReadonlyOpenPlan = 'direct' | 'stage' | 'unverifiable';

// The fault-injection seam itself (painRecallSnapshotTestHooks) lives in the
// internal pain-recall-snapshot-hooks.ts module — see its header there.

function isEnoent(err: unknown): boolean {
  if (!isRecord(err)) return false;
  return Object.hasOwn(err, 'code') && err.code === 'ENOENT';
}

/**
 * Three-state sidecar classification for one file: absent (ENOENT), present
 * (with size + content hash for fingerprinting), or unverifiable (any other
 * stat/hash failure — EACCES, EIO, …). Unverifiable is NEVER interpreted as
 * absent: an undecidable file state fails closed at the caller.
 */
type FileFingerprint =
  | { state: 'absent' }
  | { state: 'present'; size: number; hash: string }
  | { state: 'unverifiable' };

function hashFileStreaming(filePath: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return null;
  }
  try {
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.alloc(128 * 1024);
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      hash.update(read === chunk.length ? chunk : chunk.subarray(0, read));
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch { /* fd already closed */ }
  }
}

function fingerprintFile(filePath: string): FileFingerprint {
  let stats: SnapshotStatsLike;
  try {
    stats = (painRecallSnapshotTestHooks.statSync ?? fs.statSync)(filePath);
  } catch (err: unknown) {
    return isEnoent(err) ? { state: 'absent' } : { state: 'unverifiable' };
  }
  if (!stats.isFile()) return { state: 'unverifiable' };
  const hash = hashFileStreaming(filePath);
  return hash === null ? { state: 'unverifiable' } : { state: 'present', size: stats.size, hash };
}

function fingerprintsMatch(a: FileFingerprint, b: FileFingerprint): boolean {
  if (a.state !== b.state) return false;
  if (a.state === 'present' && b.state === 'present') {
    return a.size === b.size && a.hash === b.hash;
  }
  return true; // same non-present state (both absent, or both unverifiable)
}

/** Four-valued WAL sidecar classification (P2-1): absent / quiet (size 0) /
 * active (non-empty — live writer or crash residue) / unverifiable (any
 * stat/hash failure). Unverifiable is never silently "quiet"; the snapshot
 * fails closed on it. */
type WalSidecarState = 'absent' | 'quiet' | 'active' | 'unverifiable';

function classifyWalSidecar(walFingerprint: FileFingerprint): WalSidecarState {
  switch (walFingerprint.state) {
    case 'absent': return 'absent';
    case 'unverifiable': return 'unverifiable';
    case 'present': return walFingerprint.size === 0 ? 'quiet' : 'active';
  }
}

/**
 * Decide how a database may be opened without violating the strict read-only
 * contract. Classification is a plain 100-byte file-header read — no SQLite
 * involvement, no side effects. Any WAL-mode header routes to 'stage': a
 * readonly open of a WAL database can create or rewrite workspace sidecars
 * (missing `-shm`, quiet `-wal`, WAL-index recovery), so the workspace
 * original is never opened directly. A file whose header cannot be read is
 * 'unverifiable' (fail closed); a non-SQLite file is 'direct' so the real
 * open fails exactly as before.
 */
function planReadonlyOpen(dbPath: string): ReadonlyOpenPlan {
  let header: Buffer;
  try {
    const fd = fs.openSync(dbPath, 'r');
    try {
      header = Buffer.alloc(100);
      if (fs.readSync(fd, header, 0, 100, 0) < 100) return 'unverifiable';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 'unverifiable';
  }
  if (header.subarray(0, 16).toString('latin1') !== 'SQLite format 3\u0000') {
    return 'direct'; // not a SQLite file: let the real open fail exactly as before
  }
  // Header bytes 18/19 (file format write/read version): 2 = WAL, 1 = rollback journal.
  const walMode = header[18] === 2 || header[19] === 2;
  return walMode ? 'stage' : 'direct';
}

function removeStagingRoot(root: string): void {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best effort only: a leftover temp dir never affects correctness, and a
    // cleanup failure must not mask the outcome already decided here.
  }
}

/** Byte-level identity of what a staged snapshot froze (PRI-1290 Phase 0).
 * `walState` is the T0 classification of the `-wal` sidecar: 'active' means a
 * non-empty wal was copied together with the main file (the staged open
 * replays it); 'quiet'/'absent' mean the main file alone is complete.
 * Deliberately NOT exported: the only cross-package consumer (the Phase 0
 * funnel script) is plain JS and consumes the shape structurally. */
interface StagedWalSnapshotFingerprint {
  readonly mainSha256: string;
  readonly mainSize: number;
  readonly walState: 'active' | 'quiet' | 'absent';
  readonly walSha256?: string;
  readonly walSize?: number;
}

/**
 * Controlled outcome of {@link stageWalSnapshot}. The `ok` discriminant is
 * preserved verbatim from the pre-PRI-1290 private shape — every caller must
 * narrow on `ok` before touching any other field (SPEC Phase 0 v0.6).
 *
 * On success, `dispose()` removes ONLY this snapshot's private temp root; it
 * is not a general directory-deletion capability and never touches the
 * workspace source. Close every SQLite connection opened on the staged copy
 * BEFORE calling `dispose()` (Windows holds temp files hostage through open
 * handles). `dispose()` is idempotent and never throws.
 */
type StagedWalSnapshot =
  | {
      readonly ok: true;
      /** Private temp root; the staged tree is laid out under `relSegments`. */
      readonly root: string;
      /** Absolute path of the staged main database file inside `root`. */
      readonly stagedDbPath: string;
      readonly fingerprint: StagedWalSnapshotFingerprint;
      /** ISO timestamp taken at the T1 WAL-read linearization point. */
      readonly capturedAt: string;
      readonly dispose: () => void;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Stage a fingerprint-verified point-in-time snapshot of a WAL-mode database
 * for reading. The workspace original is never opened: everything happens on
 * copies under a private temp root laid out like the workspace (the caller's
 * readonly entry points then read `<root>/<relSegments>`).
 *
 * Consistency contract per snapshot:
 *   1. fingerprint (main, wal) at T0 — existence, size, SHA-256;
 *   2. copy main, plus the `-wal` when it is present and non-empty (the pair
 *      SQLite needs to recover un-checkpointed commits; `-shm` is never
 *      copied — the staged open regenerates it beside the copy);
 *   3. verify the staged copies hash-match the T0 fingerprints;
 *   4. T1 re-check ordered main → wal → main (see the ordering comment at
 *      the re-check itself): the wal read is the linearization point, the
 *      trailing main re-read is a checkpoint detector for the trailing
 *      window. Any drift at any of the three reads rejects the snapshot.
 *
 * Acceptance ⇒ staged bytes == the real database state at the linearization
 * point (the T1 WAL read): the wal is observed directly there, and the main
 * is pinned across the window by the two equal bracketing reads (main's
 * byte-image cannot return to a previous value under SQLite-only writes —
 * monotonic change counter). Writes completing before that instant are
 * always caught; writes after it are post-linearization (a correct
 * point-in-time read). An ABA sequence (commit → checkpoint → wal delete →
 * bytes back to T0) resolves safely: a surviving commit moved main and is
 * rejected; bytes truly back at T0 make the copy the current state, so
 * returning it is correct. Failure modes — mkdtemp failure, copy failure,
 * fingerprint drift, undecidable file states — all return `{ ok: false }`
 * with a machine-readable `reason`; the caller reports the source
 * `unreadable`. No sleep, no timing assumptions: tests inject deterministic
 * races through `painRecallSnapshotTestHooks`.
 */
export function stageWalSnapshot(sourceDbPath: string, relSegments: readonly string[]): StagedWalSnapshot {
  let root: string | null = null;
  let verified = false;
  try {
    const mainFingerprint = fingerprintFile(sourceDbPath);
    const walPath = `${sourceDbPath}-wal`;
    const walFingerprint = fingerprintFile(walPath);
    const walState = classifyWalSidecar(walFingerprint);
    if (mainFingerprint.state !== 'present') return { ok: false, reason: 'main_missing_or_unreadable' }; // missing/unreadable main
    if (walState === 'unverifiable') return { ok: false, reason: 'wal_state_unverifiable' }; // undecidable wal state (P2-1: fail closed)
    const copyWal = walState === 'active'; // quiet/absent: main alone is complete

    const mkdtemp = painRecallSnapshotTestHooks.mkdtempSync ?? fs.mkdtempSync;
    root = mkdtemp(path.join(os.tmpdir(), 'pd-pain-recall-stage-'));
    const stagedMain = path.join(root, ...relSegments);
    fs.mkdirSync(path.dirname(stagedMain), { recursive: true });
    fs.copyFileSync(sourceDbPath, stagedMain);
    painRecallSnapshotTestHooks.afterCopyFile?.(sourceDbPath, stagedMain);
    if (copyWal) {
      fs.copyFileSync(walPath, `${stagedMain}-wal`);
      painRecallSnapshotTestHooks.afterCopyFile?.(walPath, `${stagedMain}-wal`);
    }

    // The staged bytes must equal what we fingerprinted — a torn or tampered
    // copy is rejected before it can look like a successful read.
    if (!fingerprintsMatch(fingerprintFile(stagedMain), mainFingerprint)) return { ok: false, reason: 'staged_main_copy_mismatch' };
    if (copyWal && !fingerprintsMatch(fingerprintFile(`${stagedMain}-wal`), walFingerprint)) {
      return { ok: false, reason: 'staged_wal_copy_mismatch' };
    }

    // T1 re-check — ordered as main → wal → main so the pair sampling has a
    // single provable linearization point (the WAL read) and the trailing
    // main re-read acts as a checkpoint detector for the trailing window:
    //   r1 main — must still equal T0's main
    //   r2 wal  — the LINEARIZATION POINT; must still equal T0's wal
    //   r3 main — trailing detector; a checkpoint in (r2, r3] changes main
    //            and conservatively rejects the whole snapshot
    // Any write COMPLETING before r2 is caught: a commit changes the wal
    // (visible at r2); a checkpoint changes main (visible at r1 or r3). A
    // commit landing AFTER r2 is post-linearization — the accepted snapshot
    // is the real database state at r2, which is a correct point-in-time
    // read, not a stale one. (rc-7: no stale state reuse.)
    if (!fingerprintsMatch(fingerprintFile(sourceDbPath), mainFingerprint)) return { ok: false, reason: 't1_main_drift' };
    painRecallSnapshotTestHooks.afterT1MainFingerprint?.(sourceDbPath);
    if (!fingerprintsMatch(fingerprintFile(walPath), walFingerprint)) return { ok: false, reason: 't1_wal_drift' };
    // `capturedAt` marks the linearization point: the WAL read above. The
    // trailing main re-read is a checkpoint detector only, so its completion
    // time is deliberately NOT the snapshot time (SPEC Phase 0 v0.5).
    const capturedAt = new Date().toISOString();
    if (!fingerprintsMatch(fingerprintFile(sourceDbPath), mainFingerprint)) return { ok: false, reason: 't1_trailing_main_drift' };

    verified = true;
    const stagedRoot = root;
    let disposed = false;
    return {
      ok: true,
      root: stagedRoot,
      stagedDbPath: stagedMain,
      fingerprint: {
        mainSha256: mainFingerprint.hash,
        mainSize: mainFingerprint.size,
        walState: copyWal ? 'active' : (walState === 'quiet' ? 'quiet' : 'absent'),
        ...(copyWal && walFingerprint.state === 'present'
          ? { walSha256: walFingerprint.hash, walSize: walFingerprint.size }
          : {}),
      },
      capturedAt,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        removeStagingRoot(stagedRoot);
      },
    };
  } catch {
    return { ok: false, reason: 'staging_error' };
  } finally {
    if (root !== null && !verified) removeStagingRoot(root);
  }
}

// ── Main entry ───────────────────────────────────────────────────────────────

export async function recallPains(workspaceDir: string, query: PainRecallQuery, options?: PainRecallOptions): Promise<PainRecallResult> {
  // 1. Ledger — the identity authority. Missing/unreadable is a source-level
  //    failure, never a silent empty ledger.
  const ledgerState = readLedgerFileState(path.join(workspaceDir, '.state'));
  const ledgerAvailability: SourceAvailability =
    ledgerState.availability.status === 'ok'
      ? 'ok'
      : ledgerState.availability.status === 'empty'
        ? 'missing'
        : 'unreadable';
  if (ledgerAvailability !== 'ok') {
    return emptyResult({
      query,
      status: ledgerAvailability === 'missing' ? 'source_missing' : 'source_unreadable',
      sources: { ledger: ledgerAvailability, trajectoryDb: 'not_checked', stateDb: 'not_checked' },
    });
  }

  // 2. Canonical identity: exact ledger-key match only. Display titles and
  //    draft ids never resolve (there is no title lookup at all).
  const principleEntry = ledgerState.ledger.tree.principles[query.requestedPrincipleId];
  if (!isRecord(principleEntry) || ownString(principleEntry, 'id') === null) {
    return emptyResult({
      query,
      status: 'principle_not_found',
      sources: { ledger: 'ok', trajectoryDb: 'not_checked', stateDb: 'not_checked' },
    });
  }
  const canonicalId = query.requestedPrincipleId;
  const principleText = ownString(principleEntry, 'text');

  // 3. state.db — strict readonly, no bootstrap. Missing/unreadable keeps the
  //    reuse-evidence edges alive and only degrades lineage + diagnoses.
  //    WAL-mode databases are read through a fingerprint-verified staged
  //    snapshot so nothing in the workspace is opened, created, or modified
  //    (see WAL safety note atop this module).
  const stagedDisposers: (() => void)[] = [];
  const stateDbPath = resolveStateDbPath(workspaceDir);
  let stateDb: SourceAvailability = 'ok';
  let manager: RuntimeStateManager | null = null;
  if (!fs.existsSync(stateDbPath)) {
    stateDb = 'missing';
  } else {
    const plan = planReadonlyOpen(stateDbPath);
    let stateDbAccessRoot = workspaceDir;
    if (plan === 'unverifiable') {
      stateDb = 'unreadable';
    } else if (plan === 'stage') {
      const staged = stageWalSnapshot(stateDbPath, ['.pd', 'state.db']);
      if (!staged.ok) {
        stateDb = 'unreadable';
      } else {
        stagedDisposers.push(staged.dispose);
        stateDbAccessRoot = staged.root;
      }
    }
    if (stateDb === 'ok') {
      try {
        manager = new RuntimeStateManager({ workspaceDir: stateDbAccessRoot, readonly: true, bootstrapIfMissing: false });
        await manager.initialize();
        // getDb() is lazy — force the readonly open NOW so a present-but-corrupt
        // file is classified unreadable instead of surfacing per-query later.
        // SQLite defers the header check to the first statement, hence the
        // read-only liveness probe (SELECT 1 writes nothing).
        manager.connection.getDb().prepare('SELECT 1 AS probe').get();
      } catch {
        manager = null;
        stateDb = 'unreadable';
      }
    }
  }

  try {
    // 4. trajectory.db — the pain-event authority. Missing/unreadable is a
    //    source-level failure (recall's subject is the pain history itself).
    //    Same WAL staging rule as state.db: the workspace original is opened
    //    directly only in rollback-journal mode; any snapshot failure fails
    //    the source as unreadable — never an empty result.
    let trajectoryDb: DatabaseLike;
    try {
      const trajectoryDbPath = resolveTrajectoryDbPath(workspaceDir);
      let trajectoryAccessRoot = workspaceDir;
      if (fs.existsSync(trajectoryDbPath)) {
        const plan = planReadonlyOpen(trajectoryDbPath);
        if (plan === 'unverifiable') {
          throw new Error('readonly_precondition_failed: trajectory.db header state unverifiable');
        }
        if (plan === 'stage') {
          const staged = stageWalSnapshot(trajectoryDbPath, ['.state', 'trajectory.db']);
          if (!staged.ok) {
            throw new Error(`readonly_precondition_failed: trajectory.db snapshot could not be verified (${staged.reason})`);
          }
          stagedDisposers.push(staged.dispose);
          trajectoryAccessRoot = staged.root;
        }
      }
      trajectoryDb = openTrajectoryDbReadonly(trajectoryAccessRoot);
      // SQLite defers the file-header check to the first statement (same as
      // state.db above): probe pain_events NOW so a corrupt file or a
      // schema-less database falls into the source_unreadable classification
      // instead of escaping as a raw query error. Close before rethrowing so
      // no handle leaks into the failure path.
      try {
        trajectoryDb.prepare('SELECT 1 FROM pain_events LIMIT 1').get();
      } catch (probeErr: unknown) {
        trajectoryDb.close();
        throw probeErr;
      }
    } catch {
      const missing = !fs.existsSync(resolveTrajectoryDbPath(workspaceDir));
      return emptyResult({
        query,
        status: missing ? 'source_missing' : 'source_unreadable',
        sources: { ledger: 'ok', trajectoryDb: missing ? 'missing' : 'unreadable', stateDb },
      });
    }

    try {
      // 5. Association edges from the two authoritative sources.
      const unresolved: UnresolvedAssociation[] = [];
      const edges: RawEdge[] = [];

      const {reuseEvidence} = principleEntry;
      if (Array.isArray(reuseEvidence)) {
        for (const entry of reuseEvidence) {
          if (!isRecord(entry)) continue;
          const painId = ownString(entry, 'painId');
          const candidateId = ownString(entry, 'candidateId');
          if (painId === null || candidateId === null) continue; // malformed row: not a verifiable edge
          edges.push({
            painId,
            explicit: true,
            ref: {
              kind: 'reuse_evidence',
              candidateId,
              ...(ownString(entry, 'decidedAt') !== null ? { decidedAt: ownString(entry, 'decidedAt') ?? undefined } : {}),
              ...(ownString(entry, 'decisionId') !== null ? { decisionId: ownString(entry, 'decisionId') ?? undefined } : {}),
            },
          });
        }
      }

      const derivedIds = principleEntry.derivedFromPainIds;
      if (Array.isArray(derivedIds)) {
        for (const value of derivedIds) {
          if (typeof value !== 'string' || value.length === 0) continue;
          const candidateId = value; // candidate id by production contract, despite the field name
          if (manager === null) {
            unresolved.push({ candidateId, reason: 'state_db_unavailable' });
            continue;
          }
          let candidateTaskId: string | null = null;
          try {
            const candidate = await manager.getCandidate(candidateId);
            candidateTaskId = candidate !== null && typeof candidate.taskId === 'string' && candidate.taskId.length > 0
              ? candidate.taskId
              : null;
          } catch {
            unresolved.push({ candidateId, reason: 'candidate_query_failed' });
            continue;
          }
          if (candidateTaskId === null) {
            unresolved.push({ candidateId, reason: 'candidate_not_found' });
            continue;
          }
          let painId: string | null = null;
          try {
            const task = await manager.getTask(candidateTaskId);
            const inputRef = task !== null && typeof task.inputRef === 'string' && task.inputRef.length > 0
              ? task.inputRef
              : null;
            painId = inputRef === null ? null : canonicalPainIdFromTaskRef(inputRef);
          } catch {
            painId = null;
          }
          if (painId === null) {
            // Authoritative task-id spelling fallback: `diagnosis_<pain>` and
            // split-pipeline `diag_router-diagnosis_<pain>` both embed the pain id.
            const taskRef = candidateTaskId.startsWith('diag_router-')
              ? candidateTaskId.slice('diag_router-'.length)
              : candidateTaskId;
            const derived = canonicalPainIdFromTaskRef(taskRef);
            if (derived !== taskRef) painId = derived;
          }
          if (painId === null) {
            unresolved.push({ candidateId, reason: 'pain_unresolvable_from_candidate' });
            continue;
          }
          edges.push({
            painId,
            explicit: false,
            ref: { kind: 'candidate_lineage', candidateId, taskId: candidateTaskId },
          });
        }
      }

      // 6. Merge by real pain id — all evidence refs survive the merge.
      const merged = new Map<string, MergedEdge>();
      for (const edge of edges) {
        const existing = merged.get(edge.painId);
        if (existing) {
          existing.refs.push(edge.ref);
          existing.explicit = existing.explicit || edge.explicit;
        } else {
          merged.set(edge.painId, { painId: edge.painId, refs: [edge.ref], explicit: edge.explicit });
        }
      }

      // 7. Pain events: an edge whose pain has no persisted event is reported,
      //    not returned, and not silently dropped.
      const painRows = new Map<string, Record<string, unknown>>();
      const selectPain = trajectoryDb.prepare(
        'SELECT id, source, score, severity, text, reason, canonical_pain_id, runtime_task_id, host_kind, created_at FROM pain_events WHERE canonical_pain_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
      );
      for (const painId of [...merged.keys()]) {
        const row = selectPain.get(painId);
        if (!isRecord(row)) {
          const reason = manager !== null && (await stateDbHoldsPainDiagnosis(manager, painId))
            ? 'pain_event_only_in_state_db'
            : 'pain_event_not_found';
          unresolved.push({ painId, reason });
          merged.delete(painId);
        } else {
          painRows.set(painId, row);
        }
      }

      // 8. --pain-id: filters WITHIN the verified association set only.
      if (query.painId !== undefined) {
        if (!merged.has(query.painId)) {
          const exists = isRecord(selectPain.get(query.painId) ?? null);
          const reason = exists
            ? 'not_associated'
            : manager !== null && (await stateDbHoldsPainDiagnosis(manager, query.painId))
              ? 'pain_event_only_in_state_db'
              : 'pain_event_not_found';
          return emptyResult({
            query,
            status: 'pain_not_found',
            sources: { ledger: 'ok', trajectoryDb: 'ok', stateDb },
            overwrites: { statusDetail: reason },
          });
        }
        for (const painId of [...merged.keys()]) {
          if (painId !== query.painId) merged.delete(painId);
        }
      }

      // 9. Per-pain enrichment (diagnoses + persisted correction evidence).
      // PRI-1283 R2: governance-sourced excerpts are withheld from the
      // response when their host's consent is not granted (defense in depth
      // on top of the R3 sweep, which purges the persisted copies).
      const authorization = options?.sourceMaterialAuthorization ?? denyAllSourceMaterialAuthorization;
      const governedHostUnauthorized = (hostKind: string | null, channelText: string | null): boolean => {
        let host: SourceMaterialHostKind | null = null;
        if (channelText !== null && channelText.startsWith('codex')) host = 'codex';
        else if (channelText !== null && channelText.startsWith('workbuddy')) host = 'workbuddy';
        else if (hostKind === 'codex' || hostKind === 'workbuddy') host = hostKind;
        if (host === null) return false;
        return !authorization.isHostSourceMaterialAuthorized(host).authorized;
      };
      const entries: PainRecallEntry[] = [];
      for (const [painId, edge] of merged) {
        const row = painRows.get(painId);
        if (!isRecord(row)) continue; // step 7 guaranteed presence; guard anyway (rc-1)
        const painHost = ownString(row, 'host_kind') ?? 'unknown';
        // PRI-1283 review round 2 (directive B): an EXPLICIT Owner statement
        // (`PD记录痛苦：` / `pd pain explicit` / WorkBuddy explicit intake —
        // identified by the persisted reason marker) is an Owner act, not
        // conversation ingestion; its text/reason survive a revocation.
        // Rows without the marker stay governed (fail toward withholding).
        const painOwnerExplicit = isOwnerExplicitStatementReason(ownString(row, 'reason'));
        const painGovernanceBlocked = !painOwnerExplicit && governedHostUnauthorized(painHost, null);
        const pain: PainEventView = {
          occurredAt: ownString(row, 'created_at'),
          source: ownString(row, 'source'),
          host: painHost,
          score: typeof row.score === 'number' ? row.score : null,
          severity: ownString(row, 'severity'),
          // PRI-1283 R2: a governance-admitted pain row of a host whose
          // consent is not granted must not re-serve its conversation-derived
          // text/reason (withheld — IDs, timestamps and scores survive).
          reason: painGovernanceBlocked ? null : ownString(row, 'reason'),
          text: painGovernanceBlocked ? null : ownString(row, 'text'),
          rawStatement: null,
        };

        let diagnoses: DiagnosisView[] = [];
        // Every branch below assigns this before use (CodeQL useless-init).
        let diagnosesAvailability: ItemAvailability;
        let correction: CorrectionEvidenceView | null = null;
        // Initializer is meaningful: a successful read with no persisted
        // correction evidence keeps this 'not_recorded'.
        let correctionAvailability: ItemAvailability = 'not_recorded';
        if (manager === null) {
          diagnosesAvailability = 'unreadable';
          correctionAvailability = 'unreadable';
        } else {
          try {
            const records = await manager.getDiagnosesByPainId(painId);
            diagnoses = records.map((record) => ({
              diagnosisId: record.diagnosisId,
              taskId: record.taskId,
              category: record.category,
              rootCause: record.rootCause,
              supportingEvidence: filterEvidenceByAuthorization(
                record.evidence.map((e) => ({ sourceRef: e.sourceRef, note: e.note })),
                authorization,
              ).kept,
              confidence: record.confidence,
              isOriginalOwnerStatement: false as const,
            }));
            diagnosesAvailability = diagnoses.length > 0 ? 'available' : 'not_recorded';
          } catch {
            diagnosesAvailability = 'unreadable';
          }
          try {
            const diagnosisTask = await manager.getTask(`diagnosis_${painId}`);
            const payload = diagnosisTask !== null && typeof diagnosisTask.diagnosticJson === 'string'
              ? safeParseRecord(diagnosisTask.diagnosticJson)
              : null;
            const persisted = payload !== null ? payload.correctionEvidence : undefined;
            const correctionChannel = isRecord(persisted) ? ownString(persisted, 'channel') : null;
            // PRI-1283 review round 2 (directive B): explicit Owner submission
            // channels are Owner acts — never governed by the conversation-
            // ingestion consent ledger (same classification as the sweep and
            // the context assembler).
            const correctionBlocked = isRecord(persisted)
              && typeof persisted.text === 'string' && persisted.text.length > 0
              && !isOwnerManualCorrectionEvidence(persisted)
              && governedHostUnauthorized(painHost, correctionChannel);
            if (isRecord(persisted) && typeof persisted.text === 'string' && persisted.text.length > 0 && !correctionBlocked) {
              correction = {
                text: persisted.text,
                // PRI-1283 round 5: only an owner-manual verdict may re-serve
                // the `owner_statement` classification. A legacy agent-relayed
                // row can still carry the pre-round-3 label without a bound
                // confirmation; re-deriving through the shared judgment keeps
                // the read consistent with the recovery-time source ruling
                // (Agent-derived → no owner_statement classification).
                ...(isOwnerManualCorrectionEvidence(persisted) && ownString(persisted, 'classification') !== null ? { classification: ownString(persisted, 'classification') ?? undefined } : {}),
                ...(ownString(persisted, 'channel') !== null ? { channel: ownString(persisted, 'channel') ?? undefined } : {}),
                ...(ownString(persisted, 'sessionId') !== null ? { sessionId: ownString(persisted, 'sessionId') ?? undefined } : {}),
                ...(ownString(persisted, 'occurredAt') !== null ? { occurredAt: ownString(persisted, 'occurredAt') ?? undefined } : {}),
              };
              correctionAvailability = 'available';
            }
          } catch {
            correctionAvailability = 'unreadable';
          }
        }

        const type: AssociationType = edge.refs.length > 1
          ? 'multiple_paths'
          : edge.explicit
            ? 'explicit_reuse'
            : 'derived_from';
        const lineage: RecallLineageHop[] = [];
        for (const ref of edge.refs) {
          if (ref.kind === 'candidate_lineage') {
            lineage.push({ from: `principle:${canonicalId}`, to: ref.candidateId, relation: 'derived_from_pain_ids' });
            lineage.push({ from: ref.candidateId, to: painId, relation: 'task_input_ref' });
          } else {
            lineage.push({ from: `principle:${canonicalId}`, to: painId, relation: 'reuse_evidence_pain_id' });
          }
        }

        entries.push({
          painId,
          association: {
            type,
            confidence: edge.explicit ? 'explicit' : 'lineage_verified',
            evidenceRefs: edge.refs,
          },
          pain,
          diagnoses,
          correctionEvidence: correction,
          availability: { painEvent: 'available', diagnoses: diagnosesAvailability, correctionEvidence: correctionAvailability },
          lineage,
        });
      }

      // 10. Deterministic ranking. Default: explicit evidence first, then
      //     newest pain first, then pain id. --context only re-orders this
      //     list by local token overlap — it never adds associations.
      const contextTokens = new Set(typeof query.context === 'string' ? tokenize(query.context) : []);
      const contextUsed = contextTokens.size > 0;
      const rankOf = (entry: PainRecallEntry): number => (entry.association.confidence === 'explicit' ? 0 : 1);
      const scored = entries.map((entry) => ({
        entry,
        score: contextUsed
          ? contextOverlapScore(
              contextTokens,
              [entry.pain.reason ?? '', entry.pain.text ?? '', ...entry.diagnoses.map((d) => d.rootCause)].join(' '),
            )
          : 0,
      }));
      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const rankDelta = rankOf(a.entry) - rankOf(b.entry);
        if (rankDelta !== 0) return rankDelta;
        const aTime = a.entry.pain.occurredAt ?? '';
        const bTime = b.entry.pain.occurredAt ?? '';
        if (aTime !== bTime) return aTime < bTime ? 1 : -1; // newest first
        return a.entry.painId < b.entry.painId ? -1 : 1;
      });
      const ranked = scored.map((s) => s.entry);

      // 11. Limit + truncation.
      const truncated = ranked.length > query.limit;
      const results = ranked.slice(0, query.limit);

      // 12. Top-level status: distinguish "nothing recorded" from "cannot read".
      let status: PainRecallStatus;
      if (results.length === 0) {
        status = unresolved.length > 0 ? 'partial' : 'no_matches';
      } else {
        const degraded = results.some(
          (r) => r.availability.diagnoses === 'unreadable' || r.availability.correctionEvidence === 'unreadable',
        );
        status = degraded ? 'partial' : 'ok';
      }

      const principleContract = options?.includePrincipleContract === true
        ? (manager === null ? null : readPrincipleContract(manager, canonicalId))
        : undefined;

      return {
        schemaVersion: PAIN_RECALL_SCHEMA_VERSION,
        status,
        principle: {
          requestedId: query.requestedPrincipleId,
          canonicalId,
          identityStatus: 'resolved',
          ...(principleText !== null ? { text: principleText } : {}),
        },
        ...(principleContract !== undefined ? { principleContract } : {}),
        query: {
          limit: query.limit,
          ...(query.painId !== undefined ? { painId: query.painId } : {}),
          contextUsedForRanking: contextUsed,
          truncated,
        },
        results,
        summary: { returned: results.length, availableCandidates: ranked.length, truncated },
        sources: { ledger: 'ok', trajectoryDb: 'ok', stateDb },
        unresolvedAssociations: unresolved,
      };
    } finally {
      trajectoryDb.close();
    }
  } finally {
    if (manager !== null) {
      await manager.close().catch(() => undefined);
    }
    for (const dispose of stagedDisposers) {
      dispose();
    }
  }
}

/** Minimal structural type for the readonly trajectory connection. */
interface DatabaseLike {
  prepare(sql: string): { get(...params: unknown[]): unknown };
  close(): void;
}
