/**
 * M3 Stateful Model-Checking Harness — SPEC-PD-FORMAL-VERIFICATION-003 §4.5.
 *
 * Drives real file-backed SQLite stores (`SqliteApprovalQueueStore`,
 * `SqliteActivationStateStore`, `SqliteActivationSafetyStore`) with random
 * `fast-check` command sequences across 2 lineages, 4 artifacts, and 3 channels
 * (`code_tool_hook`, `prompt`, `defer_archive`), verifying invariants
 * I1, I2, I4, I5, I6, I7, I8, and I9 after EVERY command.
 *
 * Pinned CI seeds guarantee deterministic execution and exact local replay.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { SqliteConnection } from '../../../store/sqlite-connection.js';
import { SqliteApprovalQueueStore } from '../../sqlite-approval-store.js';
import { SqliteActivationStateStore } from '../../sqlite-activation-state-store.js';
import { SqliteActivationSafetyStore } from '../../sqlite-activation-safety-store.js';
import type { ActivationDecisionRecord } from '../../activation-control-types.js';
import type { GovernanceChannel } from '../../activation-transitions.js';
import {
  checkActivationInvariants,
  type ActivationSnapshotRow,
  type ApprovalSnapshotRow,
  type ControlSnapshotRow,
  type DecisionSnapshotRow,
  type GlobalPauseSnapshotRow,
  type GovernanceWorldSnapshot,
} from './activation-stateful-invariants.js';

interface ArtifactFixture {
  readonly artifactId: string;
  readonly lineageId: string;
  readonly digest: string;
}

const ARTIFACTS: readonly ArtifactFixture[] = [
  { artifactId: 'art-L1-v1', lineageId: 'principle-L1', digest: 'sha256:art-L1-v1' },
  { artifactId: 'art-L1-v2', lineageId: 'principle-L1', digest: 'sha256:art-L1-v2' },
  { artifactId: 'art-L2-v1', lineageId: 'principle-L2', digest: 'sha256:art-L2-v1' },
  { artifactId: 'art-L2-v2', lineageId: 'principle-L2', digest: 'sha256:art-L2-v2' },
];

interface HarnessModel {
  step: number;
  seq: number;
  previousDecisionCount: number;
  readonly approvals: Map<string, { approvalId: string; artifactId: string; channel: GovernanceChannel; status: 'pending' | 'approved' | 'rejected' }>;
  readonly recoveredSourceToShadow: Map<string, string>;
  activePauseId: string | null;
  activePauseVersion: number;
}

interface RealGovernanceSystem {
  readonly dir: string;
  readonly conn: SqliteConnection;
  readonly approvals: SqliteApprovalQueueStore;
  readonly state: SqliteActivationStateStore;
  readonly safety: SqliteActivationSafetyStore;
}

function makeTimestamp(step: number): string {
  const sec = String(step % 60).padStart(2, '0');
  const min = String(Math.floor(step / 60) % 60).padStart(2, '0');
  return `2026-12-18T00:${min}:${sec}.000Z`;
}

function createRealGovernanceSystem(): RealGovernanceSystem {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-spec003-m3-'));
  const conn = new SqliteConnection({ workspaceDir: dir, readonly: false });
  const db = conn.getDb();
  const ts = '2026-12-18T00:00:00.000Z';
  for (const [idx, art] of ARTIFACTS.entries()) {
    const taskId = `task-${idx}`;
    db.prepare(
      "INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES (?, 'diagnosis', 'pending', ?, ?)",
    ).run(taskId, ts, ts);
    db.prepare(`
      INSERT INTO pi_artifacts
        (artifact_id, artifact_kind, source_task_id, source_principle_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, 'rule', ?, ?, '[]', 'validated', ?, ?, ?)
    `).run(art.artifactId, taskId, art.lineageId, JSON.stringify({ id: art.artifactId }), ts, ts);
  }
  return {
    dir,
    conn,
    approvals: new SqliteApprovalQueueStore(conn),
    state: new SqliteActivationStateStore(conn),
    safety: new SqliteActivationSafetyStore(conn),
  };
}

function readWorldSnapshot(real: RealGovernanceSystem, model: HarnessModel): GovernanceWorldSnapshot {
  const db = real.conn.getDb();
  const actRows = db.prepare(`
    SELECT a.activation_id, a.idempotency_key, a.artifact_id, p.source_principle_id AS lineage_id,
           a.channel, a.action, a.deactivated_at
    FROM activations a
    LEFT JOIN pi_artifacts p ON p.artifact_id = a.artifact_id
  `).all() as Array<{
    activation_id: string;
    idempotency_key: string;
    artifact_id: string;
    lineage_id: string | null;
    channel: GovernanceChannel;
    action: string;
    deactivated_at: string | null;
  }>;
  const ctrlRows = db.prepare(`
    SELECT activation_id, enforcement, isolation_decision_id, version
    FROM activation_control_states
  `).all() as Array<{
    activation_id: string;
    enforcement: 'eligible' | 'safety_isolated';
    isolation_decision_id: string | null;
    version: number;
  }>;
  const decRows = db.prepare(`
    SELECT decision_id, subject_kind, activation_id, artifact_id, artifact_digest,
           decision, principal_kind, authentication_method
    FROM activation_decisions
  `).all() as Array<{
    decision_id: string;
    subject_kind: 'activation' | 'all_live_rulecode';
    activation_id: string | null;
    artifact_id: string | null;
    artifact_digest: string | null;
    decision: string;
    principal_kind: string;
    authentication_method: string;
  }>;
  const pauseRows = db.prepare(`
    SELECT pause_id, status, version FROM global_rulecode_pauses
  `).all() as Array<{ pause_id: string; status: 'paused' | 'released'; version: number }>;
  const apprRows = db.prepare(`
    SELECT approval_id, artifact_id, channel, status FROM approvals
  `).all() as Array<{ approval_id: string; artifact_id: string; channel: GovernanceChannel; status: 'pending' | 'approved' | 'rejected' }>;

  const activations: ActivationSnapshotRow[] = actRows.map((r) => ({
    activationId: r.activation_id,
    idempotencyKey: r.idempotency_key,
    artifactId: r.artifact_id,
    lineageId: r.lineage_id,
    channel: r.channel,
    action: r.action,
    deactivatedAt: r.deactivated_at,
  }));
  const controls: ControlSnapshotRow[] = ctrlRows.map((r) => ({
    activationId: r.activation_id,
    enforcement: r.enforcement,
    isolationDecisionId: r.isolation_decision_id,
    version: r.version,
  }));
  const decisions: DecisionSnapshotRow[] = decRows.map((r) => ({
    decisionId: r.decision_id,
    subjectKind: r.subject_kind,
    activationId: r.activation_id,
    artifactId: r.artifact_id,
    artifactDigest: r.artifact_digest,
    decision: r.decision,
    principalKind: r.principal_kind,
    authenticationMethod: r.authentication_method,
  }));
  const pauses: GlobalPauseSnapshotRow[] = pauseRows.map((r) => ({
    pauseId: r.pause_id,
    status: r.status,
    version: r.version,
  }));
  const approvals: ApprovalSnapshotRow[] = apprRows.map((r) => ({
    approvalId: r.approval_id,
    artifactId: r.artifact_id,
    channel: r.channel,
    status: r.status,
  }));

  return {
    activations,
    controls,
    decisions,
    pauses,
    approvals,
    previousDecisionCount: model.previousDecisionCount,
    recoveredSourceToShadow: model.recoveredSourceToShadow,
  };
}

function assertInvariants(real: RealGovernanceSystem, model: HarnessModel): void {
  const snapshot = readWorldSnapshot(real, model);
  const violations = checkActivationInvariants(snapshot);
  expect(violations).toEqual([]);
  model.previousDecisionCount = snapshot.decisions.length;
}

class EnqueueApprovalCmd implements fc.AsyncCommand<HarnessModel, RealGovernanceSystem> {
  constructor(
    private readonly artIdx: number,
    private readonly channel: 'code_tool_hook' | 'prompt' | 'defer_archive',
  ) {}

  check(m: Readonly<HarnessModel>): boolean {
    const art = ARTIFACTS[this.artIdx];
    if (!art) return false;
    return !m.approvals.has(`${art.artifactId}::${this.channel}`);
  }

  async run(m: HarnessModel, r: RealGovernanceSystem): Promise<void> {
    const art = ARTIFACTS[this.artIdx];
    if (!art) return;
    m.step += 1;
    const key = `${art.artifactId}::${this.channel}`;
    const created = await r.approvals.enqueue(
      {
        artifactId: art.artifactId,
        channel: this.channel,
        summary: `Approve ${art.artifactId}`,
        riskLevel: this.channel === 'code_tool_hook' ? 'high' : 'low',
      },
      makeTimestamp(m.step),
    );
    m.approvals.set(key, { approvalId: created.approvalId, artifactId: art.artifactId, channel: this.channel, status: 'pending' });
    assertInvariants(r, m);
  }

  toString(): string {
    return `EnqueueApproval(art=${this.artIdx}, ch=${this.channel})`;
  }
}

class DecideApprovalCmd implements fc.AsyncCommand<HarnessModel, RealGovernanceSystem> {
  constructor(
    private readonly artIdx: number,
    private readonly channel: 'code_tool_hook' | 'prompt' | 'defer_archive',
    private readonly approve: boolean,
  ) {}

  check(m: Readonly<HarnessModel>): boolean {
    const art = ARTIFACTS[this.artIdx];
    if (!art) return false;
    const entry = m.approvals.get(`${art.artifactId}::${this.channel}`);
    return entry?.status === 'pending';
  }

  async run(m: HarnessModel, r: RealGovernanceSystem): Promise<void> {
    const art = ARTIFACTS[this.artIdx];
    if (!art) return;
    const entry = m.approvals.get(`${art.artifactId}::${this.channel}`);
    if (!entry) return;
    m.step += 1;
    if (this.approve) {
      const res = await r.approvals.approve(entry.approvalId, 'owner-1', 'approved in M3');
      expect(res.ok).toBe(true);
      entry.status = 'approved';
    } else {
      const res = await r.approvals.reject(entry.approvalId, 'owner-1', 'rejected in M3');
      expect(res.ok).toBe(true);
      entry.status = 'rejected';
    }
    assertInvariants(r, m);
  }

  toString(): string {
    return `DecideApproval(art=${this.artIdx}, ch=${this.channel}, approve=${this.approve})`;
  }
}

class ResetApprovalCmd implements fc.AsyncCommand<HarnessModel, RealGovernanceSystem> {
  constructor(
    private readonly artIdx: number,
    private readonly channel: 'code_tool_hook' | 'prompt' | 'defer_archive',
  ) {}

  check(m: Readonly<HarnessModel>): boolean {
    const art = ARTIFACTS[this.artIdx];
    if (!art) return false;
    const entry = m.approvals.get(`${art.artifactId}::${this.channel}`);
    return entry?.status === 'approved';
  }

  async run(m: HarnessModel, r: RealGovernanceSystem): Promise<void> {
    const art = ARTIFACTS[this.artIdx];
    if (!art) return;
    const entry = m.approvals.get(`${art.artifactId}::${this.channel}`);
    if (!entry) return;
    m.step += 1;
    const snapshotBefore = readWorldSnapshot(r, m);
    const hasActive = snapshotBefore.activations.some(
      (a) => a.artifactId === art.artifactId && a.channel === this.channel && a.deactivatedAt === null,
    );
    const res = await r.approvals.resetToPending(entry.approvalId);
    if (hasActive) {
      // I8: must refuse reset while an active activation exists
      expect(res).toEqual({ ok: false, error: 'not_approved' });
    } else {
      expect(res).toEqual({ ok: true });
      entry.status = 'pending';
    }
    assertInvariants(r, m);
  }

  toString(): string {
    return `ResetApproval(art=${this.artIdx}, ch=${this.channel})`;
  }
}

class ActivateApprovedCmd implements fc.AsyncCommand<HarnessModel, RealGovernanceSystem> {
  constructor(
    private readonly artIdx: number,
    private readonly channel: 'code_tool_hook' | 'prompt' | 'defer_archive',
  ) {}

  check(m: Readonly<HarnessModel>): boolean {
    const art = ARTIFACTS[this.artIdx];
    if (!art) return false;
    const entry = m.approvals.get(`${art.artifactId}::${this.channel}`);
    return entry?.status === 'approved';
  }

  async run(m: HarnessModel, r: RealGovernanceSystem): Promise<void> {
    const art = ARTIFACTS[this.artIdx];
    if (!art) return;
    m.step += 1;
    m.seq += 1;
    const ts = makeTimestamp(m.step);
    const idemKey = `${art.artifactId}::${this.channel}`;
    const existing = await r.state.getActivationStatus(idemKey);

    if (this.channel === 'code_tool_hook') {
      const activationId = `act-shd-${m.seq}`;
      const call = r.state.recordShadowActivationWithOwnerDecision({
        record: {
          activationId,
          idempotencyKey: idemKey,
          artifactId: art.artifactId,
          channel: 'code_tool_hook',
          action: 'code_tool_hook_shadow_activate',
          targetRef: `impl://${art.artifactId}`,
          activatedAt: ts,
          promotedAt: null,
          deactivatedAt: null,
        },
        decisionId: `dec-shd-${m.seq}`,
        decisionIdempotencyKey: `dec-shd-key-${m.seq}`,
        artifactDigest: art.digest,
        enforcement: undefined,
        ownerId: 'owner-1',
        authenticationMethod: 'console_token',
        credentialId: 'cred-1',
        reasonCode: 'shadow_start',
        note: null,
        decidedAt: ts,
      });
      if (existing && existing.deactivatedAt === null) {
        // OD-1 / F2: active row overwrite MUST be refused
        await expect(call).rejects.toThrow(/refused overwrite of active activation/i);
      } else {
        await call;
      }
    } else {
      const action = this.channel === 'prompt' ? 'prompt_activate' : 'defer_archive';
      const call = r.state.recordActivation({
        activationId: `act-low-${m.seq}`,
        idempotencyKey: idemKey,
        artifactId: art.artifactId,
        channel: this.channel,
        action,
        targetRef: `ledger://${art.artifactId}`,
        activatedAt: ts,
        promotedAt: null,
        deactivatedAt: null,
      });
      if (existing && existing.deactivatedAt === null) {
        await expect(call).rejects.toThrow(/refused overwrite of active activation/i);
      } else {
        await call;
      }
    }
    assertInvariants(r, m);
  }

  toString(): string {
    return `ActivateApproved(art=${this.artIdx}, ch=${this.channel})`;
  }
}

class PromoteShadowToLiveCmd implements fc.AsyncCommand<HarnessModel, RealGovernanceSystem> {
  constructor(private readonly pickIdx: number) {}

  check(): boolean {
    return true;
  }

  async run(m: HarnessModel, r: RealGovernanceSystem): Promise<void> {
    const snap = readWorldSnapshot(r, m);
    const shadows = snap.activations.filter(
      (a) => a.channel === 'code_tool_hook' && a.action === 'code_tool_hook_shadow_activate' && a.deactivatedAt === null,
    );
    const target = shadows[this.pickIdx % Math.max(1, shadows.length)];
    if (!target) return;
    const ctrl = snap.controls.find((c) => c.activationId === target.activationId);
    if (!ctrl || ctrl.enforcement !== 'eligible') return;
    const art = ARTIFACTS.find((a) => a.artifactId === target.artifactId);
    if (!art) return;

    m.step += 1;
    m.seq += 1;
    const ts = makeTimestamp(m.step);
    await r.safety.commitPromotion({
      decision: {
        decisionId: `dec-promote-${m.seq}`,
        subject: { kind: 'activation', activationId: target.activationId, artifactId: target.artifactId, artifactDigest: art.digest },
        decision: 'promote_live',
        principal: { kind: 'configured_owner', ownerId: 'owner-1' },
        authentication: { method: 'console_token', credentialId: 'cred-1' },
        reasonCode: 'shadow_ready',
        note: 'M3 promote',
        evidenceSnapshotId: `snap-${m.seq}`,
        decidedAt: ts,
      },
      evidenceSnapshot: {
        snapshotId: `snap-${m.seq}`,
        snapshotDigest: `sha256:snap-${m.seq}`,
        artifactDigest: art.digest,
        lineageRefs: [art.artifactId],
        hostRuntimeVersion: 'm3-test',
        safetyGateResults: [{ checkId: 'm3_gate', status: 'passed' }],
        shadowSummary: {
          observed: 5,
          matched: 2,
          wouldBlock: 1,
          wouldAllow: 4,
          requireApproval: 0,
          autoCorrect: 0,
          errors: 0,
          neutralControl: 0,
          firstObservedAt: ts,
          lastObservedAt: ts,
        },
        configurationVersion: 'config-v1',
        redaction: { version: 'redaction-v1', rawParametersStored: false },
        createdAt: ts,
      },
      readinessEvaluationId: `ready-${m.seq}`,
      evidenceSnapshotDigest: `sha256:snap-${m.seq}`,
      expectedControlVersion: ctrl.version,
      idempotencyKey: `promote-key-${m.seq}`,
    });
    assertInvariants(r, m);
  }

  toString(): string {
    return `PromoteShadowToLive(pick=${this.pickIdx})`;
  }
}

class SafetyIsolateCmd implements fc.AsyncCommand<HarnessModel, RealGovernanceSystem> {
  constructor(private readonly pickIdx: number) {}

  check(): boolean {
    return true;
  }

  async run(m: HarnessModel, r: RealGovernanceSystem): Promise<void> {
    const snap = readWorldSnapshot(r, m);
    const activeHooks = snap.activations.filter((a) => a.channel === 'code_tool_hook' && a.deactivatedAt === null);
    const target = activeHooks[this.pickIdx % Math.max(1, activeHooks.length)];
    if (!target) return;
    const ctrl = snap.controls.find((c) => c.activationId === target.activationId);
    if (!ctrl) return;
    const art = ARTIFACTS.find((a) => a.artifactId === target.artifactId);
    if (!art) return;

    m.step += 1;
    m.seq += 1;
    const decision: ActivationDecisionRecord = {
      decisionId: `dec-iso-${m.seq}`,
      subject: { kind: 'activation', activationId: target.activationId, artifactId: target.artifactId, artifactDigest: art.digest },
      decision: 'safety_isolate',
      principal: { kind: 'system_safety', policyVersion: 'circuit-v1' },
      authentication: { method: 'system' },
      reasonCode: 'circuit_trip',
      note: 'M3 isolation',
      evidenceSnapshotId: null,
      decidedAt: makeTimestamp(m.step),
    };

    const call = r.safety.safetyIsolate(decision, ctrl.version);
    if (target.action === 'code_tool_hook_live_activate' && ctrl.enforcement === 'eligible') {
      await call;
    } else {
      // OD-2 / F5: shadow or already-isolated rows MUST be refused
      await expect(call).rejects.toThrow();
    }
    assertInvariants(r, m);
  }

  toString(): string {
    return `SafetyIsolate(pick=${this.pickIdx})`;
  }
}

class RecoverToShadowCmd implements fc.AsyncCommand<HarnessModel, RealGovernanceSystem> {
  constructor(private readonly pickIdx: number) {}

  check(): boolean {
    return true;
  }

  async run(m: HarnessModel, r: RealGovernanceSystem): Promise<void> {
    const snap = readWorldSnapshot(r, m);
    const isolated = snap.activations.filter((a) => {
      if (a.channel !== 'code_tool_hook' || a.action !== 'code_tool_hook_live_activate' || a.deactivatedAt !== null) {
        return false;
      }
      const ctrl = snap.controls.find((c) => c.activationId === a.activationId);
      return ctrl?.enforcement === 'safety_isolated';
    });
    const target = isolated[this.pickIdx % Math.max(1, isolated.length)];
    if (!target) return;
    const ctrl = snap.controls.find((c) => c.activationId === target.activationId);
    if (!ctrl) return;
    const art = ARTIFACTS.find((a) => a.artifactId === target.artifactId);
    if (!art) return;

    m.step += 1;
    m.seq += 1;
    const newActivationId = `act-rec-${m.seq}`;
    await r.safety.recoverToShadow(
      {
        decisionId: `dec-rec-${m.seq}`,
        subject: { kind: 'activation', activationId: target.activationId, artifactId: target.artifactId, artifactDigest: art.digest },
        decision: 'recover_to_shadow',
        principal: { kind: 'configured_owner', ownerId: 'owner-1' },
        authentication: { method: 'console_token', credentialId: 'cred-1' },
        reasonCode: 'owner_revalidate',
        note: 'M3 recover',
        evidenceSnapshotId: null,
        decidedAt: makeTimestamp(m.step),
      },
      { expectedControlVersion: ctrl.version, newActivationId, idempotencyKey: `rec-key-${m.seq}` },
    );
    m.recoveredSourceToShadow.set(target.activationId, newActivationId);
    assertInvariants(r, m);
  }

  toString(): string {
    return `RecoverToShadow(pick=${this.pickIdx})`;
  }
}

class GlobalPauseToggleCmd implements fc.AsyncCommand<HarnessModel, RealGovernanceSystem> {
  constructor(private readonly breakGlass: boolean) {}

  check(): boolean {
    return true;
  }

  async run(m: HarnessModel, r: RealGovernanceSystem): Promise<void> {
    m.step += 1;
    m.seq += 1;
    const ts = makeTimestamp(m.step);
    if (m.activePauseId === null) {
      const pauseId = `pause-${m.seq}`;
      const decision: ActivationDecisionRecord = this.breakGlass
        ? {
            decisionId: `dec-pause-${m.seq}`,
            subject: { kind: 'all_live_rulecode' },
            decision: 'global_emergency_pause',
            principal: { kind: 'break_glass', reason: 'local_no_auth_emergency' },
            authentication: { method: 'local_break_glass' },
            reasonCode: 'emergency_stop',
            note: null,
            evidenceSnapshotId: null,
            decidedAt: ts,
          }
        : {
            decisionId: `dec-pause-${m.seq}`,
            subject: { kind: 'all_live_rulecode' },
            decision: 'global_emergency_pause',
            principal: { kind: 'configured_owner', ownerId: 'owner-1' },
            authentication: { method: 'console_token', credentialId: 'cred-1' },
            reasonCode: 'owner_stop',
            note: null,
            evidenceSnapshotId: null,
            decidedAt: ts,
          };
      const paused = await r.safety.pauseAllLive(decision, pauseId, `pause-key-${m.seq}`);
      m.activePauseId = paused.pauseId;
      m.activePauseVersion = paused.version;
    } else {
      await r.safety.releaseGlobalPause(
        {
          decisionId: `dec-rel-${m.seq}`,
          subject: { kind: 'all_live_rulecode' },
          decision: 'global_emergency_pause_release',
          principal: { kind: 'configured_owner', ownerId: 'owner-1' },
          authentication: { method: 'console_token', credentialId: 'cred-1' },
          reasonCode: 'incident_cleared',
          note: null,
          evidenceSnapshotId: null,
          decidedAt: ts,
        },
        { pauseId: m.activePauseId, expectedVersion: m.activePauseVersion, idempotencyKey: `rel-key-${m.seq}` },
      );
      m.activePauseId = null;
      m.activePauseVersion = 0;
    }
    assertInvariants(r, m);
  }

  toString(): string {
    return `GlobalPauseToggle(breakGlass=${this.breakGlass})`;
  }
}

class DeactivateActivationCmd implements fc.AsyncCommand<HarnessModel, RealGovernanceSystem> {
  constructor(
    private readonly pickIdx: number,
    private readonly viaStoreBreakGlass: boolean,
  ) {}

  check(): boolean {
    return true;
  }

  async run(m: HarnessModel, r: RealGovernanceSystem): Promise<void> {
    const snap = readWorldSnapshot(r, m);
    const active = snap.activations.filter((a) => a.deactivatedAt === null);
    const target = active[this.pickIdx % Math.max(1, active.length)];
    if (!target) return;

    m.step += 1;
    m.seq += 1;
    const ts = makeTimestamp(m.step);

    if (target.channel !== 'code_tool_hook' || this.viaStoreBreakGlass) {
      // Exercises low-risk deactivation and OD-5 automatic break-glass audit binding for code_tool_hook
      await r.state.deactivateActivation(target.activationId, ts);
    } else {
      const art = ARTIFACTS.find((a) => a.artifactId === target.artifactId);
      if (!art) return;
      const isShadow = target.action === 'code_tool_hook_shadow_activate';
      await r.safety.deactivateWithDecision(
        {
          decisionId: `dec-deact-${m.seq}`,
          subject: { kind: 'activation', activationId: target.activationId, artifactId: target.artifactId, artifactDigest: art.digest },
          decision: isShadow ? 'reject_after_shadow' : 'emergency_deactivate',
          principal: { kind: 'configured_owner', ownerId: 'owner-1' },
          authentication: { method: 'console_token', credentialId: 'cred-1' },
          reasonCode: 'm3_deactivate',
          note: null,
          evidenceSnapshotId: null,
          decidedAt: ts,
        },
        `deact-key-${m.seq}`,
      );
    }
    assertInvariants(r, m);
  }

  toString(): string {
    return `DeactivateActivation(pick=${this.pickIdx}, storeBreakGlass=${this.viaStoreBreakGlass})`;
  }
}

const CHANNEL_ARB = fc.constantFrom<'code_tool_hook' | 'prompt' | 'defer_archive'>(
  'code_tool_hook',
  'prompt',
  'defer_archive',
);

const COMMAND_ARBS = [
  fc.tuple(fc.integer({ min: 0, max: ARTIFACTS.length - 1 }), CHANNEL_ARB).map(([a, c]) => new EnqueueApprovalCmd(a, c)),
  fc.tuple(fc.integer({ min: 0, max: ARTIFACTS.length - 1 }), CHANNEL_ARB, fc.boolean()).map(([a, c, ok]) => new DecideApprovalCmd(a, c, ok)),
  fc.tuple(fc.integer({ min: 0, max: ARTIFACTS.length - 1 }), CHANNEL_ARB).map(([a, c]) => new ResetApprovalCmd(a, c)),
  fc.tuple(fc.integer({ min: 0, max: ARTIFACTS.length - 1 }), CHANNEL_ARB).map(([a, c]) => new ActivateApprovedCmd(a, c)),
  fc.integer({ min: 0, max: 7 }).map((i) => new PromoteShadowToLiveCmd(i)),
  fc.integer({ min: 0, max: 7 }).map((i) => new SafetyIsolateCmd(i)),
  fc.integer({ min: 0, max: 7 }).map((i) => new RecoverToShadowCmd(i)),
  fc.boolean().map((bg) => new GlobalPauseToggleCmd(bg)),
  fc.tuple(fc.integer({ min: 0, max: 7 }), fc.boolean()).map(([i, bg]) => new DeactivateActivationCmd(i, bg)),
];

describe('SPEC-003 M3 Stateful Model-Checking Harness (fc.commands over Real SQLite)', () => {
  for (const seed of [20260301, 20260302, 20260303]) {
    it(`preserves invariants I1, I2, I4–I9 across random sequences (seed=${seed})`, async () => {
      await fc.assert(
        fc.asyncProperty(fc.commands(COMMAND_ARBS, { maxCommands: 25 }), async (cmds) => {
          const real = createRealGovernanceSystem();
          const model: HarnessModel = {
            step: 0,
            seq: 0,
            previousDecisionCount: 0,
            approvals: new Map(),
            recoveredSourceToShadow: new Map(),
            activePauseId: null,
            activePauseVersion: 0,
          };
          try {
            await fc.asyncModelRun(() => ({ model, real }), cmds);
          } finally {
            real.conn.close();
            fs.rmSync(real.dir, { recursive: true, force: true });
          }
        }),
        { seed, numRuns: 20 },
      );
    }, 30_000);
  }
});
