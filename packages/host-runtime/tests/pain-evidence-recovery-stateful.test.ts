import { describe, expect, it } from 'vitest';
import fc, { type AsyncCommand } from 'fast-check';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PainSignalBridge, RuntimeStateManager } from '@principles/core/runtime';
import type { DiagnosticianRunnerLike, PainSignalBridgeOptions } from '@principles/core/runtime';
import {
  readRecoveryAttempts,
  runPainEvidenceRecovery,
  writeRecoveryAttempt,
} from '../src/conversation-ingestion/pain-evidence-recovery-runner.js';

const TASK_ID = 'diagnosis_pain-x';
const PAIN_ID = 'pain-x';
const SESSION_ID = 'sess-1';
const STAGE_TASK_IDS = [
  'diag_rootcause-diagnosis_pain-x',
  'diag_distiller-diagnosis_pain-x',
  'diag_router-diagnosis_pain-x',
] as const;

type WorkerId = 'worker-a' | 'worker-b';
type WorkerLease = { readonly generation: number; readonly runId: string };
type LeaseFence = { readonly taskId: string; readonly owner: string; readonly leaseGeneration: number };
type StageTaskId = (typeof STAGE_TASK_IDS)[number];

interface MemberLeaseModel {
  status: string;
  leaseOwner: WorkerId | null;
  leaseGeneration: number;
  leaseExpiresAt: string | null;
  leases: Partial<Record<WorkerId, WorkerLease>>;
}

interface RecoveryModel {
  taskStatus: string;
  leaseOwner: WorkerId | null;
  leaseGeneration: number;
  leaseExpiresAt: string | null;
  maxLeaseGeneration: number;
  leases: Partial<Record<WorkerId, WorkerLease>>;
  stages: Record<StageTaskId, MemberLeaseModel>;
  invalidCycleDone: boolean;
  evidenceRecovered: boolean;
  payloadHealed: boolean;
  auditEntries: number;
  patrolAttempts: number;
}

interface RealSystem {
  readonly workspaceDir: string;
  readonly transcriptDb: string;
  readonly managers: Record<WorkerId, RuntimeStateManager>;
  readonly bridge: PainSignalBridge;
  runnerCalls: number;
  cleanup(): Promise<void>;
}

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'pd-recovery-stateful-'));
  mkdirSync(join(root, '.pd'), { recursive: true });
  mkdirSync(join(root, '.state'), { recursive: true });
  writeFileSync(join(root, '.state', 'conversation-ingestion-consent.json'), JSON.stringify({
    schemaVersion: '3',
    hosts: { openclaw: { decision: 'granted', disclosureVersion: 'v1', decidedAt: '2026-12-06T00:00:00Z', decidedVia: 'install_default', schemaVersion: '3' } },
  }));
  return root;
}

function createTrajectoryDb(path: string): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE user_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, raw_text TEXT, blob_ref TEXT, raw_excerpt TEXT, correction_detected INTEGER NOT NULL DEFAULT 0, correction_cue TEXT, references_assistant_turn_id INTEGER, created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE assistant_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, raw_text TEXT, sanitized_text TEXT NOT NULL, usage_json TEXT NOT NULL, empathy_signal_json TEXT NOT NULL, blob_ref TEXT, raw_excerpt TEXT, stop_reason TEXT, thinking_blocks_count INTEGER, created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, tool_name TEXT, outcome TEXT, params_json TEXT, result_preview TEXT, created_at TEXT, tool_use_id TEXT, turn_id TEXT)`);
  db.prepare('INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, result_preview, created_at, tool_use_id, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(SESSION_ID, 'pd-recall__pd_submit_pain', 'success', '{}', 'pain-x receipt', '2026-12-06T11:01:00Z', 'tu-2', 'turn-2');
  db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run(SESSION_ID, 0, null, '2026-12-06T10:00:00Z');
  db.close();
}

function createTranscriptDb(path: string): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB, event_utf8_bytes INTEGER, message_role TEXT, created_at TEXT)`);
  const insert = db.prepare('INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, message_role) VALUES (?, ?, ?, ?, ?)');
  insert.run(SESSION_ID, 1, JSON.stringify({ type: 'message', timestamp: '2026-12-06T10:00:00Z', message: { role: 'user', content: 'owner turn' } }), null, 'user');
  insert.run(SESSION_ID, 2, JSON.stringify({ type: 'message', timestamp: '2026-12-06T10:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'assistant turn' }] } }), null, 'assistant');
  db.close();
}

function invalidContradictoryPayload(): string {
  return JSON.stringify({
    sourcePainId: PAIN_ID,
    provenance: 'owner_reported_no_host_trace',
    evidence: [],
    sessionIdHint: SESSION_ID,
    painIngress: {
      version: 'v1',
      origin: { kind: 'owner_manual', channel: 'external_cli_unbound' },
      correlation: { status: 'unbound', reason: 'missing_host_session' },
      evidenceClass: { status: 'unavailable', reason: 'not_applicable_unbound' },
    },
  });
}

function countAuditEntries(workspaceDir: string): number {
  const path = join(workspaceDir, '.state', 'recovery_actions.jsonl');
  if (!existsSync(path)) return 0;
  return readFileSync(path, 'utf8').split('\n').filter((line) => line.trim().length > 0).length;
}

function skeletonUserRows(workspaceDir: string): number {
  const db = new Database(join(workspaceDir, '.state', 'trajectory.db'), { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare("SELECT COUNT(*) AS count FROM user_turns WHERE session_id = ? AND (raw_text IS NULL OR raw_text = '')").get(SESSION_ID) as { count: number };
    return row.count;
  } finally {
    db.close();
  }
}

function liveLease(status: string, leaseExpiresAt: string | null | undefined): boolean {
  if (status !== 'leased') return false;
  if (leaseExpiresAt === null || leaseExpiresAt === undefined || leaseExpiresAt.length === 0) return true;
  const expiresMs = Date.parse(leaseExpiresAt);
  return Number.isNaN(expiresMs) || expiresMs > Date.now();
}

async function createReal(): Promise<RealSystem> {
  const workspaceDir = makeWorkspace();
  const transcriptDb = join(workspaceDir, 'transcript.db');
  createTrajectoryDb(join(workspaceDir, '.state', 'trajectory.db'));
  createTranscriptDb(transcriptDb);

  const managers = {
    'worker-a': new RuntimeStateManager({ workspaceDir }),
    'worker-b': new RuntimeStateManager({ workspaceDir }),
  };
  await managers['worker-a'].initialize();
  await managers['worker-b'].initialize();
  await managers['worker-a'].createTask({
    taskId: TASK_ID,
    taskKind: 'diagnostician',
    inputRef: PAIN_ID,
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 3,
    diagnosticJson: invalidContradictoryPayload(),
  });
  for (const taskId of STAGE_TASK_IDS) {
    await managers['worker-a'].createTask({
      taskId,
      taskKind: 'diagnostician',
      inputRef: PAIN_ID,
      status: 'succeeded',
      attemptCount: 1,
      maxAttempts: 3,
    });
  }

  type BridgeOptions = PainSignalBridgeOptions;
  const runner: DiagnosticianRunnerLike = {
    run: async () => {
      throw new Error('the stateful invalid-payload path must never invoke the diagnostician runner');
    },
  };
  const bridge = new PainSignalBridge({
    stateManager: managers['worker-a'],
    runner,
    intakeService: {} as BridgeOptions['intakeService'],
    ledgerAdapter: {} as BridgeOptions['ledgerAdapter'],
    workspaceDir,
  });

  return {
    workspaceDir,
    transcriptDb,
    managers,
    bridge,
    runnerCalls: 0,
    cleanup: async () => {
      await managers['worker-a'].close();
      await managers['worker-b'].close();
      rmSync(workspaceDir, { recursive: true, force: true });
    },
  };
}

function initialMemberModel(status: string): MemberLeaseModel {
  return { status, leaseOwner: null, leaseGeneration: 0, leaseExpiresAt: null, leases: {} };
}

function initialStages(): Record<StageTaskId, MemberLeaseModel> {
  return Object.fromEntries(STAGE_TASK_IDS.map((taskId) => [taskId, initialMemberModel('succeeded')])) as Record<StageTaskId, MemberLeaseModel>;
}

function initialModel(): RecoveryModel {
  return {
    taskStatus: 'pending',
    leaseOwner: null,
    leaseGeneration: 0,
    leaseExpiresAt: null,
    maxLeaseGeneration: 0,
    leases: {},
    stages: initialStages(),
    invalidCycleDone: false,
    evidenceRecovered: false,
    payloadHealed: false,
    auditEntries: 0,
    patrolAttempts: 0,
  };
}

async function synchronizeAndAssertInvariants(m: RecoveryModel, r: RealSystem): Promise<void> {
  const task = await r.managers['worker-a'].getTask(TASK_ID);
  expect(task).not.toBeNull();
  if (task === null) throw new Error('parent task missing');
  expect(['pending', 'leased', 'succeeded', 'failed', 'retry_wait', 'needs_human_review']).toContain(task.status);

  const generation = task.leaseGeneration ?? 0;
  expect(Number.isInteger(generation)).toBe(true);
  expect(generation).toBeGreaterThanOrEqual(m.maxLeaseGeneration);
  m.maxLeaseGeneration = generation;
  m.taskStatus = task.status;
  m.leaseGeneration = generation;
  m.leaseExpiresAt = task.leaseExpiresAt ?? null;
  m.leaseOwner = task.leaseOwner === 'worker-a' || task.leaseOwner === 'worker-b' ? task.leaseOwner : null;
  if (task.status === 'leased') {
    expect(task.leaseOwner).toBeTruthy();
    expect(task.leaseExpiresAt).toBeTruthy();
  }

  for (const stageTaskId of STAGE_TASK_IDS) {
    const stage = await r.managers['worker-a'].getTask(stageTaskId);
    expect(stage).not.toBeNull();
    if (stage === null) throw new Error(`stage task missing: ${stageTaskId}`);
    const model = m.stages[stageTaskId];
    model.status = stage.status;
    model.leaseGeneration = stage.leaseGeneration ?? 0;
    model.leaseExpiresAt = stage.leaseExpiresAt ?? null;
    model.leaseOwner = stage.leaseOwner === 'worker-a' || stage.leaseOwner === 'worker-b' ? stage.leaseOwner : null;
    if (stage.status === 'leased') {
      expect(stage.leaseOwner).toBeTruthy();
      expect(stage.leaseExpiresAt).toBeTruthy();
    }
  }

  if (m.invalidCycleDone && !m.payloadHealed) {
    expect(task.status).toBe('needs_human_review');
    const payload = JSON.parse(task.diagnosticJson ?? '{}') as Record<string, unknown>;
    expect(payload.validationFailure).toMatchObject({ code: expect.stringContaining('ingress_payload_mismatch') });
  }

  if (m.evidenceRecovered) {
    expect(skeletonUserRows(r.workspaceDir)).toBe(0);
  }
  if (m.payloadHealed) {
    const payload = JSON.parse(task.diagnosticJson ?? '{}') as Record<string, unknown>;
    expect(payload.sessionIdHint).toBe(SESSION_ID);
    expect(payload.validationFailure).toBeUndefined();
    expect(payload.evidenceRecovery).toMatchObject({ sessionId: SESSION_ID, source: 'openclaw_transcript' });
    const ingress = payload.painIngress as Record<string, unknown>;
    expect(ingress.verifiedHostSession).toEqual({ status: 'verified', sessionId: SESSION_ID });
  }

  const attempts = readRecoveryAttempts(r.workspaceDir)[PAIN_ID];
  if (attempts !== undefined) {
    expect(Number.isInteger(attempts.attempts)).toBe(true);
    expect(attempts.attempts).toBeGreaterThanOrEqual(0);
    expect(typeof attempts.lastAttemptAt).toBe('string');
    expect(attempts.terminalReason === null || typeof attempts.terminalReason === 'string').toBe(true);
  }

  const auditEntries = countAuditEntries(r.workspaceDir);
  expect(auditEntries).toBeGreaterThanOrEqual(m.auditEntries);
  m.auditEntries = auditEntries;
}

abstract class StatefulCommand implements AsyncCommand<RecoveryModel, RealSystem> {
  check(_m: Readonly<RecoveryModel>): boolean {
    return true;
  }

  abstract run(m: RecoveryModel, r: RealSystem): Promise<void>;

  protected async finish(m: RecoveryModel, r: RealSystem): Promise<void> {
    await synchronizeAndAssertInvariants(m, r);
  }
}

class InvalidIngressCycleCommand extends StatefulCommand {
  override check(m: Readonly<RecoveryModel>): boolean {
    return !m.invalidCycleDone && (m.taskStatus === 'pending' || m.taskStatus === 'retry_wait');
  }

  async run(m: RecoveryModel, r: RealSystem): Promise<void> {
    const outcome = await r.bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(outcome).toMatchObject({ status: 'failed', errorCategory: 'input_invalid' });
    expect(outcome.message).toContain('ingress_payload_mismatch');
    const task = await r.managers['worker-a'].getTask(TASK_ID);
    expect(task?.status).toBe('needs_human_review');
    m.invalidCycleDone = true;
    await this.finish(m, r);
  }

  toString(): string {
    return 'invalid-ingress-cycle(S1)';
  }
}

class AcquireLeaseCommand extends StatefulCommand {
  constructor(private readonly worker: WorkerId) {
    super();
  }

  override check(m: Readonly<RecoveryModel>): boolean {
    return m.taskStatus === 'pending' || m.taskStatus === 'retry_wait';
  }

  async run(m: RecoveryModel, r: RealSystem): Promise<void> {
    const beforeGeneration = m.leaseGeneration;
    const acquisition = await r.managers[this.worker].acquireLeaseDetailed({
      taskId: TASK_ID,
      owner: this.worker,
      durationMs: 60_000,
      runtimeKind: 'test-double',
    });
    expect(acquisition.leaseGeneration).toBeGreaterThan(beforeGeneration);
    m.leases[this.worker] = { generation: acquisition.leaseGeneration, runId: acquisition.runId };
    await this.finish(m, r);
  }

  toString(): string {
    return `acquire-lease(${this.worker})`;
  }
}

class ForceExpireLeaseCommand extends StatefulCommand {
  override check(m: Readonly<RecoveryModel>): boolean {
    return m.taskStatus === 'leased';
  }

  async run(m: RecoveryModel, r: RealSystem): Promise<void> {
    const beforeGeneration = m.leaseGeneration;
    const recovered = await r.managers['worker-a'].forceExpireLease(TASK_ID);
    expect(recovered.status).toBe('pending');
    expect(recovered.leaseGeneration ?? 0).toBeGreaterThanOrEqual(beforeGeneration);
    await this.finish(m, r);
  }

  toString(): string {
    return 'force-expire-lease';
  }
}

class ExpireLeaseClockCommand extends StatefulCommand {
  override check(m: Readonly<RecoveryModel>): boolean {
    return m.taskStatus === 'leased';
  }

  async run(m: RecoveryModel, r: RealSystem): Promise<void> {
    r.managers['worker-a'].connection.getDb()
      .prepare('UPDATE tasks SET lease_expires_at = ? WHERE task_id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), TASK_ID);
    await this.finish(m, r);
  }

  toString(): string {
    return 'expire-lease-clock(simulated-crash)';
  }
}

class AcquireStageLeaseCommand extends StatefulCommand {
  constructor(private readonly stageTaskId: StageTaskId, private readonly worker: WorkerId) {
    super();
  }

  override check(m: Readonly<RecoveryModel>): boolean {
    const status = m.stages[this.stageTaskId].status;
    return status === 'pending' || status === 'retry_wait';
  }

  async run(m: RecoveryModel, r: RealSystem): Promise<void> {
    const beforeGeneration = m.stages[this.stageTaskId].leaseGeneration;
    const acquisition = await r.managers[this.worker].acquireLeaseDetailed({
      taskId: this.stageTaskId,
      owner: this.worker,
      durationMs: 60_000,
      runtimeKind: 'test-double',
    });
    expect(acquisition.leaseGeneration).toBeGreaterThan(beforeGeneration);
    m.stages[this.stageTaskId].leases[this.worker] = { generation: acquisition.leaseGeneration, runId: acquisition.runId };
    await this.finish(m, r);
  }

  toString(): string {
    return `acquire-stage-lease(${this.stageTaskId.replace('diag_', '').replace('-diagnosis_pain-x', '')},${this.worker})`;
  }
}

class ExpireStageLeaseClockCommand extends StatefulCommand {
  constructor(private readonly stageTaskId: StageTaskId) {
    super();
  }

  override check(m: Readonly<RecoveryModel>): boolean {
    return m.stages[this.stageTaskId].status === 'leased';
  }

  async run(m: RecoveryModel, r: RealSystem): Promise<void> {
    r.managers['worker-a'].connection.getDb()
      .prepare('UPDATE tasks SET lease_expires_at = ? WHERE task_id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), this.stageTaskId);
    await this.finish(m, r);
  }

  toString(): string {
    return `expire-stage-lease-clock(${this.stageTaskId.replace('diag_', '').replace('-diagnosis_pain-x', '')})`;
  }
}

class CompleteLeaseCommand extends StatefulCommand {
  constructor(private readonly worker: WorkerId) {
    super();
  }

  override check(m: Readonly<RecoveryModel>): boolean {
    const lease = m.leases[this.worker];
    return m.taskStatus === 'leased' && m.leaseOwner === this.worker && lease?.generation === m.leaseGeneration;
  }

  async run(m: RecoveryModel, r: RealSystem): Promise<void> {
    const lease = m.leases[this.worker];
    if (lease === undefined) throw new Error('command precondition failed: missing lease');
    const fence: LeaseFence = { taskId: TASK_ID, owner: this.worker, leaseGeneration: lease.generation };
    const updated = await r.managers[this.worker].markTaskSucceeded(TASK_ID, `ref-${lease.generation}`, fence, lease.runId);
    expect(updated.status).toBe('succeeded');
    await this.finish(m, r);
  }

  toString(): string {
    return `complete-lease(${this.worker})`;
  }
}

class StaleTerminalWriteCommand extends StatefulCommand {
  constructor(private readonly worker: WorkerId) {
    super();
  }

  override check(m: Readonly<RecoveryModel>): boolean {
    const lease = m.leases[this.worker];
    return lease !== undefined && !(m.taskStatus === 'leased' && m.leaseOwner === this.worker && m.leaseGeneration === lease.generation);
  }

  async run(m: RecoveryModel, r: RealSystem): Promise<void> {
    const lease = m.leases[this.worker];
    if (lease === undefined) throw new Error('command precondition failed: missing stale lease');
    const manager = r.managers[this.worker];
    const beforeTask = await manager.getTask(TASK_ID);
    const beforeRuns = await manager.getRunsByTask(TASK_ID);
    const fence: LeaseFence = { taskId: TASK_ID, owner: this.worker, leaseGeneration: lease.generation };
    await expect(manager.markTaskSucceeded(TASK_ID, 'stale-terminal-write', fence, lease.runId)).rejects.toMatchObject({ category: 'lease_conflict' });
    expect(await manager.getTask(TASK_ID)).toEqual(beforeTask);
    expect(await manager.getRunsByTask(TASK_ID)).toEqual(beforeRuns);
    await this.finish(m, r);
  }

  toString(): string {
    return `stale-terminal-write(${this.worker},S3)`;
  }
}

class DirectReopenCommand extends StatefulCommand {
  override check(): boolean {
    return true;
  }

  async run(m: RecoveryModel, r: RealSystem): Promise<void> {
    const manager = r.managers['worker-a'];
    const familyIds = [TASK_ID, ...STAGE_TASK_IDS];
    const beforeRows = await Promise.all(familyIds.map((taskId) => manager.getTask(taskId)));
    for (const row of beforeRows) expect(row).not.toBeNull();
    const liveIds = familyIds.filter((taskId, index) => {
      const row = beforeRows[index];
      return row != null && liveLease(row.status, row.leaseExpiresAt ?? null);
    });
    const reopened = await manager.reopenDiagnosticianFamilyAtomic({
      parentTaskId: TASK_ID,
      stageTaskIds: [...STAGE_TASK_IDS],
      parentPatch: {},
    });

    if (liveIds.length > 0) {
      expect(reopened).toEqual({ reopened: false, leased: liveIds });
      const afterRows = await Promise.all(familyIds.map((taskId) => manager.getTask(taskId)));
      expect(afterRows).toEqual(beforeRows);
    } else {
      expect(reopened).toEqual({ reopened: true, leased: [] });
      for (const [index, taskId] of familyIds.entries()) {
        const after = await manager.getTask(taskId);
        expect(after?.status).toBe('pending');
        expect(after?.attemptCount).toBe(0);
        expect(after?.leaseOwner ?? null).toBeNull();
        expect(after?.leaseGeneration ?? 0).toBeGreaterThan(beforeRows[index]?.leaseGeneration ?? 0);
      }
    }
    await this.finish(m, r);
  }

  toString(): string {
    return 'direct-family-reopen(S3)';
  }
}

class RecoverEvidenceCommand extends StatefulCommand {
  async run(m: RecoveryModel, r: RealSystem): Promise<void> {
    const manager = r.managers['worker-a'];
    const familyIds = [TASK_ID, ...STAGE_TASK_IDS];
    const familyBefore = await Promise.all(familyIds.map((taskId) => manager.getTask(taskId)));
    const beforeTask = familyBefore[0] ?? null;
    const liveIds = familyIds.filter((taskId, index) => {
      const row = familyBefore[index];
      return row != null && liveLease(row.status, row.leaseExpiresAt ?? null);
    });
    const beforeAuditEntries = countAuditEntries(r.workspaceDir);
    const payloadHealedBefore = m.payloadHealed;
    const reopenWasOwed = readRecoveryAttempts(r.workspaceDir)[PAIN_ID]?.reopenPending === true;
    const outcome = await runPainEvidenceRecovery({
      workspaceDir: r.workspaceDir,
      painId: PAIN_ID,
      mode: 'execute',
      nowIso: '2026-12-07T00:00:00Z',
      openclawAgentDbs: [r.transcriptDb],
    });

    if (liveIds.length > 0) {
      expect(outcome).toMatchObject({ status: 'deferred', reason: 'diagnosis_in_flight' });
      expect(countAuditEntries(r.workspaceDir)).toBe(beforeAuditEntries);
      expect((await manager.getTask(TASK_ID))?.diagnosticJson).toBe(beforeTask?.diagnosticJson);
    } else {
      expect(outcome.status).toBe('recovered');
      if (outcome.status !== 'recovered') throw new Error(`unexpected recovery outcome ${outcome.status}`);
      expect(outcome.painSessionReanchor.status).not.toBe('refused');
      m.evidenceRecovered = true;
      expect(skeletonUserRows(r.workspaceDir)).toBe(0);
      const beforeLeaseExpired = beforeTask?.status === 'leased'
        && beforeTask.leaseExpiresAt != null
        && Date.parse(beforeTask.leaseExpiresAt) <= Date.now();
      if (beforeLeaseExpired && !reopenWasOwed) {
        if (payloadHealedBefore && outcome.alreadyRecovered) {
          // Nothing changed — no new evidence, the payload is already healed.
          // The expired lease is the recovery sweep's job, not a family reopen:
          // a reopen would reset the epoch-local attempt accounting (silently
          // unbounding total retries) and discard completed stage progress, the
          // exact destruction the 2026-12-07 incident pinned against.
          expect(outcome.reopened).toBe(false);
          const familyAfter = await Promise.all(familyIds.map((taskId) => manager.getTask(taskId)));
          expect(familyAfter).toEqual(familyBefore);
        } else {
          // New evidence (or an unhealed payload) behind a dead lease: the reopen
          // is owed — this is the pre-existing correct path, not the sweep's job.
          expect(outcome.reopened).toBe(true);
        }
      }
      if (outcome.reopened) {
        const parent = await r.managers['worker-a'].getTask(TASK_ID);
        expect(parent?.status).toBe('pending');
        for (const taskId of STAGE_TASK_IDS) {
          expect((await r.managers['worker-a'].getTask(taskId))?.status).toBe('pending');
        }
      }
      if (!outcome.reopened && outcome.alreadyRecovered && beforeTask?.status === 'succeeded') {
        expect((await r.managers['worker-a'].getTask(TASK_ID))?.status).toBe('succeeded');
      }
      if (outcome.reopened || beforeTask?.status !== 'leased') m.payloadHealed = true;
    }
    await this.finish(m, r);
  }

  toString(): string {
    return 'recover-evidence(S2/S4)';
  }
}

class RunRecoverySweepCommand extends StatefulCommand {
  async run(m: RecoveryModel, r: RealSystem): Promise<void> {
    const manager = r.managers['worker-a'];
    const familyIds = [TASK_ID, ...STAGE_TASK_IDS];
    const beforeRows = await Promise.all(familyIds.map((taskId) => manager.getTask(taskId)));
    const result = await manager.runRecoverySweep();
    expect(result.errors).toEqual([]);
    const afterRows = await Promise.all(familyIds.map((taskId) => manager.getTask(taskId)));
    for (const [index, before] of beforeRows.entries()) {
      const after = afterRows[index];
      expect(before).not.toBeNull();
      expect(after).not.toBeNull();
      if (before == null || after == null) continue;
      const expired = before.status === 'leased'
        && before.leaseExpiresAt != null
        && Date.parse(before.leaseExpiresAt) < Date.now();
      if (!expired) {
        // The sweep never touches a live lease or a non-leased row.
        expect(after.status).toBe(before.status);
        expect(after.attemptCount).toBe(before.attemptCount);
      } else {
        // The sweep — and only the sweep — owns expired leases. It reschedules
        // or fails the task WITHOUT erasing the epoch-local attempt accounting
        // that bounds total retries, and it never drags the rest of the family
        // back to pending the way a family reopen would.
        expect(['retry_wait', 'failed']).toContain(after.status);
        expect(after.attemptCount).toBe(before.attemptCount);
        expect(after.attemptCount).toBeGreaterThan(0);
        expect(after.leaseOwner ?? null).toBeNull();
        expect(after.leaseGeneration ?? 0).toBeGreaterThan(before.leaseGeneration ?? 0);
      }
    }
    await this.finish(m, r);
  }

  toString(): string {
    return 'run-recovery-sweep(lease-reaper)';
  }
}

class PatrolBookkeepingCommand extends StatefulCommand {
  async run(m: RecoveryModel, r: RealSystem): Promise<void> {
    const before = readRecoveryAttempts(r.workspaceDir)[PAIN_ID];
    const attempts = (before?.attempts ?? 0) + 1;
    writeRecoveryAttempt(r.workspaceDir, PAIN_ID, {
      attempts,
      lastAttemptAt: `2026-12-07T00:00:${String(attempts % 60).padStart(2, '0')}Z`,
      terminalReason: null,
    });
    const after = readRecoveryAttempts(r.workspaceDir)[PAIN_ID];
    expect(after?.attempts).toBe(attempts);
    if (before?.reopenPending === true) expect(after?.reopenPending).toBe(true);
    m.patrolAttempts = attempts;
    await this.finish(m, r);
  }

  toString(): string {
    return 'patrol-bookkeeping(S2)';
  }
}

const workerArb = fc.constantFrom<WorkerId>('worker-a', 'worker-b');
const stageTaskArb = fc.constantFrom(...STAGE_TASK_IDS);
const commandArbs = [
  fc.constant(new InvalidIngressCycleCommand()),
  workerArb.map((worker) => new AcquireLeaseCommand(worker)),
  fc.constant(new ForceExpireLeaseCommand()),
  fc.constant(new ExpireLeaseClockCommand()),
  workerArb.map((worker) => new CompleteLeaseCommand(worker)),
  workerArb.map((worker) => new StaleTerminalWriteCommand(worker)),
  fc.tuple(stageTaskArb, workerArb).map(([stageTaskId, worker]) => new AcquireStageLeaseCommand(stageTaskId, worker)),
  stageTaskArb.map((stageTaskId) => new ExpireStageLeaseClockCommand(stageTaskId)),
  fc.constant(new DirectReopenCommand()),
  fc.constant(new RecoverEvidenceCommand()),
  fc.constant(new RunRecoverySweepCommand()),
  fc.constant(new PatrolBookkeepingCommand()),
];

const requiredPrefix: readonly StatefulCommand[] = [
  new InvalidIngressCycleCommand(),
  new RecoverEvidenceCommand(),
  new AcquireLeaseCommand('worker-a'),
  new ExpireLeaseClockCommand(),
  new RecoverEvidenceCommand(),
  new RunRecoverySweepCommand(),
  new AcquireStageLeaseCommand(STAGE_TASK_IDS[1], 'worker-a'),
  new DirectReopenCommand(),
  new ExpireStageLeaseClockCommand(STAGE_TASK_IDS[1]),
  new DirectReopenCommand(),
  new AcquireLeaseCommand('worker-b'),
  new StaleTerminalWriteCommand('worker-a'),
  new CompleteLeaseCommand('worker-b'),
  new RecoverEvidenceCommand(),
];

const sequences = fc.commands(commandArbs, { maxCommands: 14 }).map((tail) => [...requiredPrefix, ...tail]);

const STATEFUL_SEEDS = [
  -2065373390, -1005675287, 1450361140, 928086787, -2048891770,
  1106735661, 1407364520, -980765465, 857550106, -596862543,
  -1250408612, 1475689227, 763122926, 1624512373, -218512816,
  274313583, 562442242, 395456377, 1352045188, -1588003821,
] as const;

describe('SPEC-PD-FORMAL-VERIFICATION-001 M1 — stateful pain-evidence recovery model suite', () => {
  it('preserves S1-S4 across interleavings of invalid ingress, leases, crashes, reopen and recovery', async () => {
    for (const seed of STATEFUL_SEEDS) {
      await fc.assert(
        fc.asyncProperty(sequences, async (commands) => {
          const real = await createReal();
          const model = initialModel();
          try {
            await fc.asyncModelRun(() => ({ model, real }), commands);
          } finally {
            await real.cleanup();
          }
        }),
        { numRuns: 1, seed },
      );
    }
  }, 120_000);

  it('defers recovery and rejects family reopen behind a live lease on a stage task, then clears only the expired lease', async () => {
    const real = await createReal();
    try {
      const model = initialModel();
      await new InvalidIngressCycleCommand().run(model, real);
      await new RecoverEvidenceCommand().run(model, real);

      const manager = real.managers['worker-a'];
      const stageTaskId = STAGE_TASK_IDS[0];
      const familyIds = [TASK_ID, ...STAGE_TASK_IDS];
      await manager.acquireLeaseDetailed({ taskId: stageTaskId, owner: 'worker-a', durationMs: 60_000, runtimeKind: 'test-double' });
      const leasedRows = await Promise.all(familyIds.map((taskId) => manager.getTask(taskId)));
      const auditBefore = countAuditEntries(real.workspaceDir);

      const deferred = await runPainEvidenceRecovery({
        workspaceDir: real.workspaceDir,
        painId: PAIN_ID,
        mode: 'execute',
        nowIso: '2026-12-07T00:00:00Z',
        openclawAgentDbs: [real.transcriptDb],
      });
      expect(deferred).toMatchObject({ status: 'deferred', reason: 'diagnosis_in_flight', leased: [stageTaskId] });
      expect(countAuditEntries(real.workspaceDir)).toBe(auditBefore);
      expect(await Promise.all(familyIds.map((taskId) => manager.getTask(taskId)))).toEqual(leasedRows);

      const rejected = await manager.reopenDiagnosticianFamilyAtomic({
        parentTaskId: TASK_ID,
        stageTaskIds: [...STAGE_TASK_IDS],
        parentPatch: {},
      });
      expect(rejected).toEqual({ reopened: false, leased: [stageTaskId] });
      expect(await Promise.all(familyIds.map((taskId) => manager.getTask(taskId)))).toEqual(leasedRows);

      real.managers['worker-a'].connection.getDb()
        .prepare('UPDATE tasks SET lease_expires_at = ? WHERE task_id = ?')
        .run(new Date(Date.now() - 60_000).toISOString(), stageTaskId);
      const reopened = await manager.reopenDiagnosticianFamilyAtomic({
        parentTaskId: TASK_ID,
        stageTaskIds: [...STAGE_TASK_IDS],
        parentPatch: {},
      });
      expect(reopened).toEqual({ reopened: true, leased: [] });
      for (const taskId of familyIds) {
        expect((await manager.getTask(taskId))?.status).toBe('pending');
      }
    } finally {
      await real.cleanup();
    }
  });
});
