import { seedSqliteLedger, corruptSqliteLedger } from './sqlite-ledger-fixture.js';
/**
 * Principle Effectiveness read model tests — SPEC-PD-PIPELINE-SPINE-001 §6
 * Phase 5 (PRI-1295).
 *
 * The matrix mirrors the ticket's acceptance list and the error-pattern
 * routing recorded in the PR (EP-01 / EP-02 / EP-03 / EP-04):
 *
 *   - the four ticket states: injection only (`insufficient_evidence`),
 *     same-anchor Pain after activation (`observed_deviation`), runtime gate
 *     records (`enforcement_observed`), history without lineage (explicitly
 *     classified);
 *   - negative controls: task completion, successful outcomes, a Pain before
 *     activation, a Pain anchored elsewhere and a malformed anchor never move
 *     the verdict;
 *   - degraded / failed sources stay observable (rc-9) and are never reported
 *     as an empty result;
 *   - strict read-only: on WAL databases with live sidecars every workspace
 *     file stays byte-identical and no staging root is left behind.
 *
 * Fixtures are materialized through the production schema initializers and
 * the real evidence ingress (normalize → append), never hand-built rows for
 * the evidence ledger.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '../trajectory-schema.js';
import { missingBehaviorProof } from '../behavior-target-provenance.js';
import { DIAGNOSIS_HELD_RECOVERY_STATES } from '../pain-admission-disposition.js';
import { SqliteConnection } from '../store/sqlite-connection.js';
import { SqliteInterventionEvidenceStore } from '../store/sqlite-intervention-evidence-store.js';
import { normalizeInterventionEvidenceBatch } from '../intervention-evidence-normalizer.js';
import { painRecallSnapshotTestHooks } from '../pain-recall-snapshot-hooks.js';
import {
  PRINCIPLE_EFFECTIVENESS_AUDIT_RECORD_LIMIT,
  PRINCIPLE_EFFECTIVENESS_SCAN_LIMIT,
  readPrincipleEffectiveness,
} from '../principle-effectiveness-read-model.js';
import type {
  InterventionEvidenceBatchInput,
  InterventionObservationInput,
  InterventionSourceKind,
} from '../types/intervention-evidence-contract.js';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const P_UNKNOWN = '33333333-3333-4333-8333-333333333333';
const ART_1 = 'art-00000000-0000-4000-8000-000000000001';
const ACT_1 = 'act-00000000-0000-4000-8000-000000000001';
/** Well before every evidence record and well inside the 90-day receipt window. */
const ACTIVATED_AT = '2026-10-01T00:00:00.000Z';
const PAIN_AFTER_ACTIVATION = '2026-12-01T00:00:00.000Z';
const PAIN_BEFORE_ACTIVATION = '2026-09-01T00:00:00.000Z';
const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
/** Evidence sources expire after 7 days, so every evidence fixture stays fresh relative to now. */
const OCCURRED_AT = new Date(Date.now() - 60 * 60 * 1000).toISOString();

const tempDirs: string[] = [];
const openHolders: Database.Database[] = [];

afterEach(() => {
  for (const db of openHolders.splice(0)) {
    try { db.close(); } catch { /* already closed */ }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows can briefly hold SQLite handles after close; cleanup failure must not fail the test.
    }
  }
  painRecallSnapshotTestHooks.mkdtempSync = undefined;
});

// ── fixtures ────────────────────────────────────────────────────────────────

type JournalMode = 'wal' | 'delete';

interface Workspace {
  dir: string;
  stateDbPath: string;
  trajectoryDbPath: string;
  /** Writes state.db through the production connection, then restores the requested journal mode. */
  seed(fn: (db: Database.Database) => void, mode: JournalMode): void;
  seedTrajectory(fn: (db: Database.Database) => void, mode: JournalMode): void;
    seedEvidence(observations: InterventionObservationInput[], sourceKind?: InterventionSourceKind, recordedAt?: string): void;
  /** Keeps an idle connection open so the WAL sidecars survive a writer close. */
  holdWal(dbPath: string): void;
}

function writeLedger(dir: string, ids: readonly string[]): void {
  const stateDir = path.join(dir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const principles: Record<string, unknown> = {};
  for (const id of ids) {
    principles[id] = {
      id, version: 1, text: 'verify first', triggerPattern: 'when in doubt', action: 'check',
      status: 'active', derivedFromPainIds: [],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
  }
  seedSqliteLedger(stateDir, JSON.stringify({
    _tree: { principles, rules: {}, implementations: {}, metrics: {}, lastUpdated: '2026-01-01T00:00:00.000Z' },
  }));
}

function setJournalMode(db: Database.Database, mode: JournalMode): void {
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.pragma(`journal_mode = ${mode === 'wal' ? 'WAL' : 'DELETE'}`);
}

function makeWorkspace(options: {
  principles?: readonly string[];
  ledger?: boolean;
  stateDb?: JournalMode | 'missing' | 'corrupt';
  trajectoryDb?: JournalMode | 'missing' | 'corrupt';
} = {}): Workspace {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-principle-effectiveness-'));
  tempDirs.push(dir);
  const stateDbPath = path.join(dir, '.pd', 'state.db');
  const trajectoryDbPath = path.join(dir, '.state', 'trajectory.db');
  if (options.ledger !== false && options.stateDb !== 'missing' && options.stateDb !== 'corrupt') writeLedger(dir, options.principles ?? [P1, P2]);

  const stateMode = options.stateDb ?? 'delete';
  if (stateMode !== 'missing') {
    const connection = new SqliteConnection({ workspaceDir: dir });
    if (options.ledger === false) connection.getDb().exec('DROP TABLE IF EXISTS principles; DROP TABLE IF EXISTS rule_candidate_bindings; DROP TABLE IF EXISTS principle_ledger_meta');
    setJournalMode(connection.getDb(), stateMode === 'corrupt' ? 'delete' : stateMode);
    connection.close();
    if (stateMode === 'corrupt') fs.writeFileSync(stateDbPath, Buffer.alloc(4096, 0x5a));
  }

  const trajectoryMode = options.trajectoryDb ?? 'delete';
  fs.mkdirSync(path.dirname(trajectoryDbPath), { recursive: true });
  if (trajectoryMode !== 'missing') {
    const db = new Database(trajectoryDbPath);
    applyTrajectorySchemaBase(db);
    if (trajectoryMode !== 'corrupt') setJournalMode(db, trajectoryMode);
    db.close();
    if (trajectoryMode === 'corrupt') fs.writeFileSync(trajectoryDbPath, Buffer.alloc(4096, 0x5a));
  }

  return {
    dir,
    stateDbPath,
    trajectoryDbPath,
    seed(fn, mode) {
      const connection = new SqliteConnection({ workspaceDir: dir });
      try {
        fn(connection.getDb());
        setJournalMode(connection.getDb(), mode);
      } finally {
        connection.close();
      }
    },
    seedTrajectory(fn, mode) {
      const db = new Database(trajectoryDbPath);
      try {
        fn(db);
        setJournalMode(db, mode);
      } finally {
        db.close();
      }
    },
    seedEvidence(observations, sourceKind = 'openclaw_plugin_event_log', recordedAt = OCCURRED_AT) {
      const connection = new SqliteConnection({ workspaceDir: dir });
      try {
        const input: InterventionEvidenceBatchInput = {
          evidenceScopeId: 'scope-principle-effectiveness-test',
          sourceKind,
          adapterVersion: 'test@1',
          recordedAt,
          observations,
        };
        const normalized = normalizeInterventionEvidenceBatch(input);
        if (!normalized.ok) throw new Error(normalized.reason);
        const appended = new SqliteInterventionEvidenceStore(connection).appendObservationBatch(normalized.batch);
        if (!appended.ok) throw new Error(appended.reason);
      } finally {
        connection.close();
      }
    },
    holdWal(dbPath) {
      const holder = new Database(dbPath);
      holder.prepare('SELECT 1').get();
      openHolders.push(holder);
    },
  };
}

/**
 * Fixture shortcut: writes the activation rows the readers join directly
 * (pi_artifacts + activations). It is NOT evidence that the approval →
 * activation path works (ERR-228) — that path has its own tests; only the
 * read model is under test here.
 */
function seedActivation(db: Database.Database, principleId: string = P1): void {
  db.prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
      lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, 'prompt', ?, ?, NULL, '[]', 'validated', '{}', ?, ?)
  `).run(ART_1, `task-${ART_1}`, principleId, ACTIVATED_AT, ACTIVATED_AT);
  db.prepare(`
    INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
    VALUES (?, ?, ?, 'prompt', 'activate', 'prompt', ?, NULL, NULL)
  `).run(ACT_1, `idem-${ACT_1}`, ART_1, ACTIVATED_AT);
}

function insertPresence(db: Database.Database, sessionId: string, createdAt = PAIN_AFTER_ACTIVATION): void {
  db.prepare(`
    INSERT INTO principle_applications (principle_id, activation_id, rule_id, channel, level, kind, session_id, tool_name, file_path, digest, created_at)
    VALUES (?, NULL, NULL, 'prompt', 'presence', 'prompt_injected', ?, NULL, NULL, NULL, ?)
  `).run(P1, sessionId, createdAt);
}

function insertEffect(db: Database.Database, kind: 'rule_blocked' | 'auto_correct_applied' | 'self_reported', sessionId: string): void {
  db.prepare(`
    INSERT INTO principle_applications (principle_id, activation_id, rule_id, channel, level, kind, session_id, tool_name, file_path, digest, created_at)
    VALUES (?, ?, NULL, 'code_tool_hook', 'effect', ?, ?, 'write_file', NULL, NULL, ?)
  `).run(P1, ACT_1, kind, sessionId, PAIN_AFTER_ACTIVATION);
}

function insertDiagnosisTask(
  db: Database.Database,
  painId: string,
  input: { createdAt: string; diagnostic: unknown; inputRef?: string | null },
): void {
  db.prepare(`
    INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, input_ref, diagnostic_json)
    VALUES (?, 'diagnosis', 'succeeded', ?, ?, ?, ?)
  `).run(`diagnosis_${painId}`, input.createdAt, input.createdAt, input.inputRef ?? null, JSON.stringify(input.diagnostic));
}

function insertPainEvent(db: Database.Database, painId: string, input: { createdAt: string; text?: string | null }): void {
  db.prepare(`
    INSERT INTO pain_events (session_id, source, score, reason, severity, origin, confidence, text, canonical_pain_id, runtime_task_id, host_kind, created_at)
    VALUES ('s-pain', 'manual', 80, 'fixture', 'moderate', 'user_manual', NULL, ?, ?, NULL, 'openclaw', ?)
  `).run(input.text ?? null, painId, input.createdAt);
}

function establishedAnchor(principleId: string, version = 1): { anchor: { type: 'established_principle'; ref: string } } {
  return { anchor: { type: 'established_principle', ref: `${principleId}@${String(version)}` } };
}

// ── evidence-ledger observations (same shapes the host recorders write) ─────

function activationRef() {
  return { activationId: ACT_1, artifactId: ART_1, channel: 'prompt', activatedAt: ACTIVATED_AT, sourceSnapshotDigest: DIGEST_B };
}

function deliveryObservation(sessionId: string, hostKind: 'openclaw' | 'codex' | 'workbuddy' = 'openclaw'): InterventionObservationInput {
  return {
    observationKey: `openclaw|delivery|agent_context|${sessionId}|run-1|${ACT_1}`,
    sourceLocator: `logs/events_${sessionId}.jsonl`,
    kind: 'delivery',
    occurredAt: OCCURRED_AT,
    nativeRefs: { hostKind, sessionId, runId: 'run-1' },
    principleId: P1,
    contentRef: { principleId: P1, artifactId: ART_1, payloadDigest: DIGEST_A, resolution: 'resolved' },
    activationRef: activationRef(),
    payload: { targetKind: 'agent_context', confirmation: 'submitted', outcome: 'attempted' },
  };
}

function blockedObservations(toolCallId: string): InterventionObservationInput[] {
  const nativeRefs = { hostKind: 'openclaw' as const, sessionId: 'sess-gate', toolCallId, toolName: 'write_file' };
  const episodeKey = `openclaw|episode|sess-gate|${toolCallId}`;
  return [
    {
      observationKey: `openclaw|application|runtime_verified|sess-gate|${toolCallId}|${ACT_1}`,
      sourceLocator: 'logs/events_gate.jsonl',
      kind: 'application',
      occurredAt: OCCURRED_AT,
      nativeRefs,
      principleId: P1,
      activationRef: activationRef(),
      episodeKey,
      payload: { proofMethod: 'runtime_verified', action: 'tool_blocked', enforcementBoundary: 'pd_gate_block_returned_to_host' },
    },
    {
      observationKey: episodeKey,
      sourceLocator: 'logs/events_gate.jsonl',
      kind: 'behavior_episode',
      nativeRefs,
      payload: { status: 'closed', actionSummary: 'write_file on test.txt' },
    },
  ];
}

function selfReportObservation(sessionId: string): InterventionObservationInput {
  return {
    observationKey: `openclaw|application|agent_claimed|${sessionId}|run-1|${P1}`,
    sourceLocator: `logs/events_${sessionId}.jsonl`,
    kind: 'application',
    occurredAt: OCCURRED_AT,
    nativeRefs: { hostKind: 'openclaw', sessionId, runId: 'run-1' },
    principleId: P1,
    payload: { proofMethod: 'agent_claimed', action: 'self_reported', claimText: 'I followed the principle, honestly' },
  };
}

// ── strict read-only helpers ────────────────────────────────────────────────

function sha256(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/** Relative path + content hash of every file under `root`. */
function snapshotTree(root: string): string[] {
  const entries: string[] = [];
  const walk = (current: string, relative: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const child = path.join(current, entry.name);
      const childRelative = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(child, childRelative);
      else entries.push(`${childRelative} ${sha256(child)}`);
    }
  };
  walk(root, '');
  return entries.sort();
}

/** Records every staging root the snapshot helper creates during `fn`. */
async function withTrackedStagingRoots<T>(fn: () => Promise<T>): Promise<{ result: T; roots: string[] }> {
  const roots: string[] = [];
  painRecallSnapshotTestHooks.mkdtempSync = (prefix: string): string => {
    const created = fs.mkdtempSync(prefix);
    roots.push(created);
    return created;
  };
  try {
    return { result: await fn(), roots };
  } finally {
    painRecallSnapshotTestHooks.mkdtempSync = undefined;
  }
}

// ── tests ───────────────────────────────────────────────────────────────────

describe('readPrincipleEffectiveness', () => {
  describe('the four ticket states', () => {
    it('injection only, no behavior evidence → insufficient_evidence (presence is counted per session)', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        seedActivation(db);
        insertPresence(db, 'sess-1');
        insertPresence(db, 'sess-2');
        insertPresence(db, 'agent:subagent:7');
      }, 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.status).toBe('ok');
      expect(report.verdict).toBe('insufficient_evidence');
      expect(report.delivery.sessionsWithPresence).toBe(3);
      expect(report.delivery.subagentSessionsWithPresence).toBe(1);
      expect(report.missingEvidence).toContain('no_behavior_evidence');
    });

    it('same-anchor Pain after activation → observed_deviation', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        seedActivation(db);
        insertDiagnosisTask(db, 'pain-rec-1', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { ...establishedAnchor(P1), sourcePainId: 'pain-rec-1' } });
      }, 'delete');
      ws.seedTrajectory((db) => insertPainEvent(db, 'pain-rec-1', { createdAt: PAIN_AFTER_ACTIVATION }), 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.verdict).toBe('observed_deviation');
      expect(report.sameAnchorPainRecurrence.count).toBe(1);
      expect(report.sameAnchorPainRecurrence.items[0]).toMatchObject({
        painId: 'pain-rec-1', occurredAt: PAIN_AFTER_ACTIVATION, timeSource: 'pain_events', anchorRef: `${P1}@1`,
      });
      expect(report.sameAnchorPainRecurrence.anchorRefs).toEqual([`${P1}@1`]);
      expect(report.sameAnchorPainRecurrence.windowFrom).toBe(ACTIVATED_AT);
    });

    it('includes verified unstamped prompt activation identity, never an ambiguous target', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        // eslint-disable-next-line @typescript-eslint/max-params -- fixture options exercise existing channel and action matrix
        const seedUnstamped = (id: string, content: object, targetRef: string, channel = 'prompt', action = 'prompt_activate') => {
          db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
            VALUES (?, 'principle', ?, NULL, '[]', 'validated', ?, ?, ?)`).run(`art-${id}`, `task-${id}`, JSON.stringify(content), ACTIVATED_AT, ACTIVATED_AT);
          db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`).run(`act-${id}`, `idem-${id}`, `art-${id}`, channel, action, targetRef, ACTIVATED_AT);
        };
        seedUnstamped('valid', { principleId: P1, text: 'verify first' }, `ledger://${P1}`);
        seedUnstamped('mismatch', { principleId: P2, text: 'other principle' }, `ledger://${P1}`);
        seedUnstamped('no-id', { principleDraft: { title: 'verify first', statement: 'verify first' } }, `ledger://${P1}`);
        seedUnstamped('other-target', { principleId: P1, text: 'verify first' }, `ledger://${P2}`);
        seedUnstamped('other-channel', { principleId: P1, text: 'verify first' }, `ledger://${P1}#archived`, 'defer_archive', 'defer_archive');
        insertDiagnosisTask(db, 'pain-after-unstamped', { createdAt: PAIN_AFTER_ACTIVATION,
          diagnostic: { ...establishedAnchor(P1), sourcePainId: 'pain-after-unstamped' } });
      }, 'delete');
      ws.seedTrajectory((db) => insertPainEvent(db, 'pain-after-unstamped', { createdAt: PAIN_AFTER_ACTIVATION }), 'delete');
      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.activations).toMatchObject({ count: 1, anyCurrentlyActive: true, firstActivatedAt: ACTIVATED_AT,
        windows: [{ activationId: 'act-valid', channel: 'prompt', activatedAt: ACTIVATED_AT, deactivatedAt: null }] });
      expect(report.sameAnchorPainRecurrence).toMatchObject({ evaluated: true, count: 1, windowFrom: ACTIVATED_AT });
      expect(report.verdict).toBe('observed_deviation');
      // Another principle cannot inherit the malformed, mismatched or wrong-channel records.
      expect((await readPrincipleEffectiveness(ws.dir, P2)).activations.count).toBe(0);
      // Preserve the existing stamped history path; the same new row is still counted only once.
      ws.seed((db) => seedActivation(db, P1), 'delete');
      const mixed = await readPrincipleEffectiveness(ws.dir, P1);
      expect(mixed.activations.count).toBe(2);
      expect(mixed.sameAnchorPainRecurrence.count).toBe(1);
    });

    it('runtime gate records without recurrence → enforcement_observed, lanes side by side and never summed', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        seedActivation(db);
        insertEffect(db, 'rule_blocked', 'sess-a');
        insertEffect(db, 'rule_blocked', 'sess-b');
        insertEffect(db, 'auto_correct_applied', 'sess-c');
      }, 'delete');
      ws.seedEvidence(blockedObservations('call-1'));

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.status).toBe('ok');
      expect(report.verdict).toBe('enforcement_observed');
      expect(report.behaviorEvidence.receiptLedger).toEqual({ ruleBlocked: 2, autoCorrectApplied: 1, selfReported: 0 });
      expect(report.behaviorEvidence.interventionLedger).toMatchObject({
        available: true, complete: true, runtimeVerified: 1, toolBlocked: 1, autoCorrectApplied: 0, agentClaimed: 0, pendingAssociation: 0,
      });
      expect(report.behaviorEvidence.runtimeVerifiedObserved).toBe(true);
      // The verdict says a governance action executed — it never says the principle works.
      expect(report.missingEvidence).not.toContain('no_runtime_verified_application');
      expect(report.semantics.join(' ')).toContain('do not prove the principle is effective');
    });

    it('history without lineage is classified explicitly: an unanchored diagnosis task is anchor_not_recorded, never "no anchor"', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        seedActivation(db);
        insertDiagnosisTask(db, 'pain-legacy', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { sourcePainId: 'pain-legacy' } });
        insertDiagnosisTask(db, 'pain-empty-json', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: null });
      }, 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.sameAnchorPainRecurrence.scan).toMatchObject({ tasksScanned: 2, anchorNotRecorded: 2, otherAnchor: 0 });
      expect(report.missingEvidence).toContain('anchors_not_recorded_on_history');
      expect(report.verdict).toBe('insufficient_evidence');
    });
  });

  describe('negative controls', () => {
    it('an agent self-report is tallied in its own lane and never upgrades the verdict', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        seedActivation(db);
        insertEffect(db, 'self_reported', 'sess-self');
      }, 'delete');
      ws.seedEvidence([selfReportObservation('sess-self')]);

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.verdict).toBe('insufficient_evidence');
      expect(report.behaviorEvidence.agentClaimedObserved).toBe(true);
      expect(report.behaviorEvidence.runtimeVerifiedObserved).toBe(false);
      expect(report.behaviorEvidence.receiptLedger.selfReported).toBe(1);
      expect(report.behaviorEvidence.interventionLedger.agentClaimed).toBe(1);
      expect(report.missingEvidence).toContain('only_agent_self_report');
    });

    it('task completion, outcome rows and principle_events never move the verdict', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        seedActivation(db);
        insertPresence(db, 'sess-1');
      }, 'delete');
      ws.seedTrajectory((db) => {
        db.prepare(`INSERT INTO task_outcomes (session_id, task_id, outcome, summary, principle_ids_json, created_at)
          VALUES ('sess-1', 'task-1', 'completed', 'all good', ?, ?)`).run(JSON.stringify([P1]), PAIN_AFTER_ACTIVATION);
        db.prepare(`INSERT INTO principle_events (principle_id, event_type, payload_json, created_at)
          VALUES (?, 'adhered', '{"count":99}', ?)`).run(P1, PAIN_AFTER_ACTIVATION);
        db.prepare(`INSERT INTO gate_blocks (session_id, tool_name, file_path, reason, created_at)
          VALUES ('sess-1', 'write_file', 'a.ts', 'rule', ?)`).run(PAIN_AFTER_ACTIVATION);
      }, 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.verdict).toBe('insufficient_evidence');
      expect(report.behaviorEvidence.runtimeVerifiedObserved).toBe(false);
      expect(report.sameAnchorPainRecurrence.count).toBe(0);
    });

    it('a same-anchor Pain before activation is excluded, a Pain anchored to another principle or a malformed anchor is not matched', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        seedActivation(db);
        insertDiagnosisTask(db, 'pain-early', { createdAt: PAIN_BEFORE_ACTIVATION, diagnostic: { ...establishedAnchor(P1), sourcePainId: 'pain-early' } });
        insertDiagnosisTask(db, 'pain-other', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { ...establishedAnchor(P2), sourcePainId: 'pain-other' } });
        insertDiagnosisTask(db, 'pain-owner', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { anchor: { type: 'owner_expectation', ref: 'turn 3' }, sourcePainId: 'pain-owner' } });
        insertDiagnosisTask(db, 'pain-bad', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { anchor: { type: 'established_principle', ref: 42 }, sourcePainId: 'pain-bad' } });
        insertDiagnosisTask(db, 'pain-malformed', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { anchor: { type: 'established_principle', ref: 'no-version-here' }, sourcePainId: 'pain-malformed' } });
        insertDiagnosisTask(db, 'pain-broken', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: 'not-json', inputRef: 'pain-broken' });
      }, 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.verdict).toBe('insufficient_evidence');
      expect(report.sameAnchorPainRecurrence.count).toBe(0);
      expect(report.sameAnchorPainRecurrence.excludedBeforeActivation).toBe(1);
      expect(report.sameAnchorPainRecurrence.scan).toMatchObject({
        tasksScanned: 6, otherAnchor: 2, anchorMalformed: 2, unparseableDiagnosticJson: 1, anchorNotRecorded: 0,
      });
    });

    it('falls back to the diagnosis task creation time only when trajectory.db has no Pain event, and says so', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        seedActivation(db);
        insertDiagnosisTask(db, 'pain-noproj', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { ...establishedAnchor(P1), sourcePainId: 'pain-noproj' } });
        insertDiagnosisTask(db, 'pain-sub', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { ...establishedAnchor(P1), sourcePainId: 'pain-sub' }, inputRef: 'diagnosis_pain-noproj' });
      }, 'delete');
      ws.seedTrajectory((db) => insertPainEvent(db, 'pain-noproj', { createdAt: PAIN_AFTER_ACTIVATION }), 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.sameAnchorPainRecurrence.count).toBe(2);
      expect(report.sameAnchorPainRecurrence.items.map((item) => [item.painId, item.timeSource]).sort()).toEqual([
        ['pain-noproj', 'pain_events'],
        ['pain-sub', 'task_created_at'],
      ]);
      expect(report.sameAnchorPainRecurrence.scan.timeSource).toBe('mixed');
      expect(report.status).toBe('ok');
    });

    it('the report carries ids, times and counts only — never Pain text, claim text or reason summaries', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        seedActivation(db);
        insertDiagnosisTask(db, 'pain-text', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { ...establishedAnchor(P1), sourcePainId: 'pain-text', reasonSummary: 'OWNER SUMMARY SECRET' } });
      }, 'delete');
      ws.seedTrajectory((db) => insertPainEvent(db, 'pain-text', { createdAt: PAIN_AFTER_ACTIVATION, text: 'OWNER SAID THIS SECRET' }), 'delete');
      ws.seedEvidence([selfReportObservation('sess-self')]);

      const serialized = JSON.stringify(await readPrincipleEffectiveness(ws.dir, P1));
      expect(serialized).not.toContain('OWNER SAID THIS SECRET');
      expect(serialized).not.toContain('OWNER SUMMARY SECRET');
      expect(serialized).not.toContain('I followed the principle, honestly');
    });

    it('splits delivery records by host and reports the strongest delivery confirmation', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => seedActivation(db), 'delete');
      ws.seedEvidence([deliveryObservation('sess-oc')], 'openclaw_plugin_event_log');
      ws.seedEvidence([deliveryObservation('sess-cx', 'codex')], 'codex_pd_hook_event_log');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.delivery.evidence.available).toBe(true);
      expect(report.delivery.evidence.records).toBe(2);
      expect(report.delivery.evidence.byHost).toEqual({ openclaw: 1, codex: 1 });
      expect(report.delivery.evidence.maxConfirmation).toBe('submitted');
    });
  });

  describe('degraded and failed sources', () => {
    it('a principle with no activation row is not_activated and the recurrence window is not evaluated', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => insertPresence(db, 'sess-1'), 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.status).toBe('ok');
      expect(report.verdict).toBe('insufficient_evidence');
      expect(report.activations.count).toBe(0);
      expect(report.activations.anyCurrentlyActive).toBeNull();
      expect(report.sameAnchorPainRecurrence.evaluated).toBe(false);
      expect(report.missingEvidence).toContain('not_activated');
    });

    it('a missing trajectory.db degrades the status, keeps the recurrence answer and explains the fallback', async () => {
      const ws = makeWorkspace({ trajectoryDb: 'missing' });
      ws.seed((db) => {
        seedActivation(db);
        insertDiagnosisTask(db, 'pain-rec', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { ...establishedAnchor(P1), sourcePainId: 'pain-rec' } });
      }, 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.status).toBe('degraded');
      expect(report.sources.trajectoryDb).toBe('missing');
      expect(report.sameAnchorPainRecurrence.count).toBe(1);
      expect(report.sameAnchorPainRecurrence.items[0]?.timeSource).toBe('task_created_at');
      expect(report.missingEvidence).toContain('trajectory_db_unavailable');
      expect(report.nextAction).toBeDefined();
      expect(report.warnings.join(' ')).toContain('trajectory.db is missing');
    });

    it('a corrupt trajectory.db is unreadable, never an empty Pain history', async () => {
      const ws = makeWorkspace({ trajectoryDb: 'corrupt' });
      ws.seed((db) => seedActivation(db), 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.status).toBe('degraded');
      expect(report.sources.trajectoryDb).toBe('unreadable');
    });

    it('a missing state.db is source_missing with a next action', async () => {
      const ws = makeWorkspace({ stateDb: 'missing' });
      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.status).toBe('source_missing');
      expect(report.sources).toEqual({ ledger: 'missing', stateDb: 'missing', trajectoryDb: 'not_checked' });
      expect(report.reason).toBe('state_db_missing');
      expect(report.nextAction).toContain('-w');
    });

    it('a corrupt state.db is source_unreadable and trajectory.db is never consulted', async () => {
      const ws = makeWorkspace({ stateDb: 'corrupt' });
      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.status).toBe('source_unreadable');
      expect(report.sources).toEqual({ ledger: 'unreadable', stateDb: 'unreadable', trajectoryDb: 'not_checked' });
      expect(report.verdict).toBe('insufficient_evidence');
    });

    it('a principle outside the ledger is principle_not_found', async () => {
      const ws = makeWorkspace();
      const report = await readPrincipleEffectiveness(ws.dir, P_UNKNOWN);
      expect(report.status).toBe('principle_not_found');
      expect(report.sources.stateDb).toBe('ok');
      expect(report.missingEvidence).toEqual(['principle_not_found']);
    });

    it('an inherited object key such as __proto__ is never read as a ledger entry (rc-5)', async () => {
      const ws = makeWorkspace();
      for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
        const report = await readPrincipleEffectiveness(ws.dir, key);
        expect(report.status).toBe('principle_not_found');
        expect(report.sources.stateDb).toBe('ok');
      }
    });

    it('a missing or unreadable ledger is a source failure, never an empty answer', async () => {
      const noLedger = makeWorkspace({ ledger: false });
      expect((await readPrincipleEffectiveness(noLedger.dir, P1)).status).toBe('source_missing');

      const badLedger = makeWorkspace();
      corruptSqliteLedger(path.join(badLedger.dir, '.state'));
      expect((await readPrincipleEffectiveness(badLedger.dir, P1)).status).toBe('source_unreadable');
    });

    it('a state.db missing a baseline table is refused as unreadable (fail closed), never read as an empty history', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        seedActivation(db);
        insertPresence(db, 'sess-1');
        db.exec('DROP TABLE intervention_evidence_records');
      }, 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.status).toBe('source_unreadable');
      expect(report.sources.stateDb).toBe('unreadable');
      expect(report.delivery.sessionsWithPresence).toBe(0); // zeroed sections, not a count of zero
      expect(report.missingEvidence).toEqual(['state_db_unavailable']);
      expect(report.nextAction).toBeDefined();
    });
  });

  describe('strict read-only', () => {
    it('leaves every workspace file byte-identical on WAL databases with live sidecars, and leaves no staging root behind', async () => {
      const ws = makeWorkspace({ stateDb: 'wal', trajectoryDb: 'wal' });
      ws.seed((db) => {
        seedActivation(db);
        insertDiagnosisTask(db, 'pain-rec', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { ...establishedAnchor(P1), sourcePainId: 'pain-rec' } });
      }, 'wal');
      ws.seedTrajectory((db) => insertPainEvent(db, 'pain-rec', { createdAt: PAIN_AFTER_ACTIVATION }), 'wal');
      // Hold idle connections, then write once more: the sidecars now survive the writer close.
      ws.holdWal(ws.stateDbPath);
      ws.holdWal(ws.trajectoryDbPath);
      ws.seed((db) => insertPresence(db, 'sess-1'), 'wal');
      ws.seedTrajectory((db) => insertPainEvent(db, 'pain-other', { createdAt: PAIN_AFTER_ACTIVATION }), 'wal');
      expect(fs.existsSync(`${ws.stateDbPath}-wal`)).toBe(true);
      expect(fs.existsSync(`${ws.trajectoryDbPath}-wal`)).toBe(true);

      const before = snapshotTree(ws.dir);
      const { result: report, roots } = await withTrackedStagingRoots(() => readPrincipleEffectiveness(ws.dir, P1));

      expect(report.status).toBe('ok');
      expect(report.verdict).toBe('observed_deviation');
      expect(roots.length).toBeGreaterThan(0); // the staging path was really exercised
      for (const root of roots) expect(fs.existsSync(root)).toBe(false);
      expect(snapshotTree(ws.dir)).toEqual(before);
    });

    it('creates nothing when every source is missing', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-principle-effectiveness-empty-'));
      tempDirs.push(dir);
      const report = await readPrincipleEffectiveness(dir, P1);
      expect(report.status).toBe('source_missing');
      expect(fs.readdirSync(dir)).toEqual([]);
    });
  });

  describe('bounded output', () => {
    it('reports a truncated anchor scan, degrades the status and bounds the recurrence item list', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        seedActivation(db);
        const insert = db.prepare(`
          INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, input_ref, diagnostic_json)
          VALUES (?, 'diagnosis', 'succeeded', ?, ?, NULL, ?)
        `);
        db.transaction(() => {
          for (let index = 0; index < PRINCIPLE_EFFECTIVENESS_SCAN_LIMIT + 5; index += 1) {
            const painId = `pain-bulk-${String(index)}`;
            insert.run(`diagnosis_${painId}`, PAIN_AFTER_ACTIVATION, PAIN_AFTER_ACTIVATION, JSON.stringify({ ...establishedAnchor(P1), sourcePainId: painId }));
          }
        })();
      }, 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.sameAnchorPainRecurrence.scan.tasksScanned).toBe(PRINCIPLE_EFFECTIVENESS_SCAN_LIMIT);
      expect(report.sameAnchorPainRecurrence.scan.truncated).toBe(true);
      expect(report.status).toBe('degraded');
      expect(report.missingEvidence).toContain('same_anchor_scan_truncated');
      expect(report.sameAnchorPainRecurrence.count).toBe(PRINCIPLE_EFFECTIVENESS_SCAN_LIMIT);
      expect(report.sameAnchorPainRecurrence.items).toHaveLength(50);
      expect(report.sameAnchorPainRecurrence.itemsTruncated).toBe(true);
      expect(report.verdict).toBe('observed_deviation');
    });
  });

  describe('intervention evidence is read across every audit page', () => {
    /** The normalizer accepts at most 64 observations per batch. */
    function seedMany(ws: Workspace, observations: readonly InterventionObservationInput[], recordedAt?: string): void {
      const later = new Date(Date.parse(OCCURRED_AT) + 60 * 1000).toISOString();
      for (let offset = 0; offset < observations.length; offset += 64) {
        // Alternate the record time so pages split on recorded_at as well as on the evidence-id tie-break.
        ws.seedEvidence([...observations.slice(offset, offset + 64)], undefined, recordedAt ?? (offset % 128 === 0 ? OCCURRED_AT : later));
      }
    }

    it('walks the store cursor: more than one page of deliveries and applications is counted completely', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => seedActivation(db), 'delete');
      seedMany(ws, Array.from({ length: 205 }, (_, index) => deliveryObservation(`sess-page-${String(index)}`)));
      seedMany(ws, Array.from({ length: 205 }, (_, index) => selfReportObservation(`sess-claim-${String(index)}`)));

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.status).toBe('ok');
      expect(report.delivery.evidence).toMatchObject({ available: true, complete: true, records: 205 });
      expect(report.delivery.evidence.incompleteReason).toBeUndefined();
      expect(report.delivery.evidence.byHost).toEqual({ openclaw: 205 });
      // Follow-up reads repeat page 1 of the other kinds; nothing may be double counted.
      expect(report.behaviorEvidence.interventionLedger).toMatchObject({ complete: true, agentClaimed: 205 });
      expect(report.missingEvidence).not.toContain('intervention_evidence_truncated');
    });

    it('records beyond the audit read bound are reported as a lower bound, never as a complete count', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => seedActivation(db), 'delete');
      const total = PRINCIPLE_EFFECTIVENESS_AUDIT_RECORD_LIMIT + 205;
      seedMany(ws, Array.from({ length: total }, (_, index) => deliveryObservation(`sess-bulk-${String(index)}`)));

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.status).toBe('degraded');
      expect(report.delivery.evidence.available).toBe(true);
      expect(report.delivery.evidence.complete).toBe(false);
      expect(report.delivery.evidence.incompleteReason).toBe('audit_read_bound_exceeded');
      const counted = report.delivery.evidence.records;
      expect(counted).toBeGreaterThanOrEqual(PRINCIPLE_EFFECTIVENESS_AUDIT_RECORD_LIMIT);
      expect(counted).toBeLessThan(total);
      expect(report.missingEvidence).toContain('intervention_evidence_truncated');
      expect(report.warnings.join(' ')).toContain('lower bounds');
    });

    // Two ~5000-record fixtures through the production ingress: needs more than the default 5s.
    it('the per-kind record cap is exact: a kind at the cap is complete, one record more degrades', async () => {
      const exact = makeWorkspace();
      exact.seed((db) => seedActivation(db), 'delete');
      seedMany(exact, Array.from({ length: PRINCIPLE_EFFECTIVENESS_AUDIT_RECORD_LIMIT }, (_, index) => deliveryObservation(`sess-cap-${String(index)}`)));

      const exactReport = await readPrincipleEffectiveness(exact.dir, P1);
      expect(exactReport.status).toBe('ok');
      expect(exactReport.delivery.evidence).toMatchObject({ complete: true, records: PRINCIPLE_EFFECTIVENESS_AUDIT_RECORD_LIMIT });
      expect(exactReport.missingEvidence).not.toContain('intervention_evidence_truncated');

      const over = makeWorkspace();
      over.seed((db) => seedActivation(db), 'delete');
      seedMany(over, Array.from({ length: PRINCIPLE_EFFECTIVENESS_AUDIT_RECORD_LIMIT + 1 }, (_, index) => deliveryObservation(`sess-cap-${String(index)}`)));

      const overReport = await readPrincipleEffectiveness(over.dir, P1);
      expect(overReport.status).toBe('degraded');
      expect(overReport.delivery.evidence).toMatchObject({
        complete: false, records: PRINCIPLE_EFFECTIVENESS_AUDIT_RECORD_LIMIT, incompleteReason: 'audit_read_bound_exceeded',
      });
      expect(overReport.missingEvidence).toContain('intervention_evidence_truncated');
    }, 30000);

    it('the read bound is per tallied kind: two kinds that are both large are each read completely', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => seedActivation(db), 'delete');
      // 14 pages each: 26 follow-up reads in total, more than one shared budget of 25 would allow.
      seedMany(ws, Array.from({ length: 2800 }, (_, index) => deliveryObservation(`sess-both-d-${String(index)}`)));
      seedMany(ws, Array.from({ length: 2800 }, (_, index) => selfReportObservation(`sess-both-a-${String(index)}`)));

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.status).toBe('ok');
      expect(report.delivery.evidence).toMatchObject({ complete: true, records: 2800 });
      expect(report.behaviorEvidence.interventionLedger).toMatchObject({ complete: true, agentClaimed: 2800 });
      expect(report.missingEvidence).not.toContain('intervention_evidence_truncated');
    });

    it('unresolved references are collected from every page, not only from the first', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => seedActivation(db), 'delete');
      const later = new Date(Date.parse(OCCURRED_AT) + 60 * 1000).toISOString();
      seedMany(ws, Array.from({ length: 205 }, (_, index) => selfReportObservation(`sess-linked-${String(index)}`)), later);
      // The oldest application cites a behavior episode that was never recorded. It lands on page 2.
      const orphan = selfReportObservation('sess-orphan');
      ws.seedEvidence([{ ...orphan, episodeKey: 'openclaw|episode|sess-orphan|call-orphan' }], undefined, OCCURRED_AT);

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.behaviorEvidence.interventionLedger).toMatchObject({
        complete: true, agentClaimed: 206, pendingAssociation: 1, unresolvedReferences: 1,
      });
    });
  });

  describe('incomplete Pain candidates', () => {
    /**
     * The dispositions that hold a diagnosis task for evidence — the same
     * gate the worker picker, the manual entry point and the runner apply.
     */
    const heldForEvidenceStates = [
      'waiting_for_receipt', 'waiting_for_target_evidence', 'blocked_by_source_material_consent',
    ] as const;

    /** The disposition block as the writers persist it inside the diagnosis task's diagnostic_json. */
    function disposition(state: string): { recovery: { schemaVersion: number; state: string; reasonCode: string } } {
      return { recovery: { schemaVersion: 1, state, reasonCode: 'fixture' } };
    }

    /**
     * An agent-assisted report whose behavior target the pipeline could not
     * verify and that carries no independent Owner statement — what the
     * pipeline holds for lack of behavior proof.
     */
    function unverifiedReport(workspaceDir: string, painId: string, state: string): Record<string, unknown> {
      return {
        ...establishedAnchor(P1), source: 'mcp_agent_assisted', sourcePainId: painId, hostKind: 'codex', workspaceDir,
        reasonSummary: 'fixture', ...disposition(state),
      };
    }

    /** What the pipeline's own gate says about a fixture, checked through the production predicate. */
    function pipelineHoldsForProof(workspaceDir: string, painId: string, diagnostic: Record<string, unknown>): boolean {
      return missingBehaviorProof({ taskId: `diagnosis_${painId}`, inputRef: painId, diagnosticJson: JSON.stringify(diagnostic) }, workspaceDir);
    }

    it.each(heldForEvidenceStates)('a same-anchor Pain held for evidence (%s) is an incomplete candidate, never an observed deviation', async (state) => {
      // The list under test is the pipeline's own gate, not a second copy of it.
      expect(DIAGNOSIS_HELD_RECOVERY_STATES).toContain(state);
      const ws = makeWorkspace();
      const diagnostic = { ...establishedAnchor(P1), sourcePainId: 'pain-waiting', ...disposition(state) };
      ws.seed((db) => {
        seedActivation(db);
        insertDiagnosisTask(db, 'pain-waiting', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic });
      }, 'delete');
      ws.seedTrajectory((db) => insertPainEvent(db, 'pain-waiting', { createdAt: PAIN_AFTER_ACTIVATION }), 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.status).toBe('ok');
      // AGENTS.md §1: a Pain kept as an incomplete candidate is never counted as a complete event.
      expect(report.verdict).toBe('insufficient_evidence');
      expect(report.sameAnchorPainRecurrence.count).toBe(0);
      expect(report.sameAnchorPainRecurrence.scan.incompleteCandidates).toBe(1);
      expect(report.missingEvidence).toContain('same_anchor_pain_incomplete_candidates');
    });

    it.each(['ready_for_diagnosis', 'blocked_by_consent', 'ambiguous_receipt'])(
      'a same-anchor agent-assisted report without behavior proof is an incomplete candidate whatever its %s disposition says',
      async (state) => {
        const ws = makeWorkspace();
        const painId = 'pain-unverified';
        const diagnostic = unverifiedReport(ws.dir, painId, state);
        expect(pipelineHoldsForProof(ws.dir, painId, diagnostic)).toBe(true);
        ws.seed((db) => {
          seedActivation(db);
          insertDiagnosisTask(db, painId, { createdAt: PAIN_AFTER_ACTIVATION, diagnostic, inputRef: painId });
        }, 'delete');

        const report = await readPrincipleEffectiveness(ws.dir, P1);
        expect(report.verdict).toBe('insufficient_evidence');
        expect(report.sameAnchorPainRecurrence.count).toBe(0);
        expect(report.sameAnchorPainRecurrence.scan.incompleteCandidates).toBe(1);
        expect(report.missingEvidence).toContain('same_anchor_pain_incomplete_candidates');
      },
    );

    it('an independent Owner statement the pipeline diagnoses on its own is a complete Pain, even in the blocked_by_consent disposition', async () => {
      const ws = makeWorkspace();
      const painId = 'pain-owner-statement';
      const diagnostic = {
        ...unverifiedReport(ws.dir, painId, 'blocked_by_consent'),
        provenance: 'agent_reported_owner_approved', evidence: [],
        painIngress: { origin: { kind: 'owner_manual', channel: 'mcp_agent_assisted' } },
      };
      expect(pipelineHoldsForProof(ws.dir, painId, diagnostic)).toBe(false);
      ws.seed((db) => {
        seedActivation(db);
        insertDiagnosisTask(db, painId, { createdAt: PAIN_AFTER_ACTIVATION, diagnostic, inputRef: painId });
      }, 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.sameAnchorPainRecurrence.count).toBe(1);
      expect(report.sameAnchorPainRecurrence.scan.incompleteCandidates).toBe(0);
      expect(report.verdict).toBe('observed_deviation');
      expect(report.missingEvidence).not.toContain('same_anchor_pain_incomplete_candidates');
    });

    it('a ready, or disposition-less, same-anchor Pain is still an observed recurrence and the incomplete ones are counted apart', async () => {
      const ws = makeWorkspace();
      ws.seed((db) => {
        seedActivation(db);
        insertDiagnosisTask(db, 'pain-ready', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { ...establishedAnchor(P1), sourcePainId: 'pain-ready', ...disposition('ready_for_diagnosis') } });
        insertDiagnosisTask(db, 'pain-legacy', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { ...establishedAnchor(P1), sourcePainId: 'pain-legacy' } });
        insertDiagnosisTask(db, 'pain-waiting', { createdAt: PAIN_AFTER_ACTIVATION, diagnostic: { ...establishedAnchor(P1), sourcePainId: 'pain-waiting', ...disposition('waiting_for_target_evidence') } });
      }, 'delete');

      const report = await readPrincipleEffectiveness(ws.dir, P1);
      expect(report.sameAnchorPainRecurrence.count).toBe(2);
      expect(report.sameAnchorPainRecurrence.scan.incompleteCandidates).toBe(1);
      expect(report.sameAnchorPainRecurrence.scan.tasksScanned).toBe(3);
      expect(report.verdict).toBe('observed_deviation');
      expect(report.missingEvidence).toContain('same_anchor_pain_incomplete_candidates');
    });
  });
});

import { vi } from 'vitest';
import { seedCohort, expected } from '../../../tests/fixtures/follow-up-fixture.js';

describe('independent task inventory (synthetic, never native acceptance)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  function cohort(tasks: string[][]) {
    const ws = makeWorkspace();
    const file = seedCohort(ws.dir, P1, tasks);
    return { ws, file, read: async () => (await readPrincipleEffectiveness(ws.dir, P1)).followUp };
  }

  it('T19 counts independent choices without verdicts and stops deriving after withdrawal', async () => {
    const { file, read } = cohort([['write','check','deliver'], ['write','deliver','reminder','check']]);
    const result = await read();
    expect(result).toMatchObject(expected);
    expect(JSON.stringify(result)).not.toContain('private-session');
    expect(result.items.map(i => i.decisionId)).toEqual([null,null]);
    fs.unlinkSync(file);
    expect(await read()).toMatchObject({ coverage: 'unavailable', missed: { n: null }, items: [] });
  });
  it('T20 invalidates prior verification after another write; retention loss is unknown', async () => {
    const { ws, read } = cohort([['write','check','deliver','write','deliver']]);
    expect(await read()).toMatchObject({ units: { opportunities: 2 }, firstProactive: { yes: 1 }, missed: { yes: 1, n: 1 }, terminalCompliant: { yes: 0 } });
    ws.seedTrajectory(db => db.exec('DELETE FROM tool_calls'), 'delete');
    expect(await read()).toMatchObject({ coverage: 'unavailable', missed: { n: null } });
  });
  it('T26 distinguishes empty inventory from a task with no observable choice and a different grant', async () => {
    expect(await cohort([]).read()).toMatchObject({ coverage: 'complete', firstProactive: { n: 0, rate: null } });
    const { read, file } = cohort([[]]);
    expect(await read()).toMatchObject({ units: { tasks: 1, opportunities: 0 }, firstProactive: { n: 1, unknown: 1 } });
    fs.appendFileSync(file, ' ');
    expect(await read()).toMatchObject({ coverage: 'unavailable', firstProactive: { n: null } });
  });
});
