import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  CandidateIntakeService,
  PainSignalBridge,
  PrincipleTreeLedgerAdapter,
  RuntimeStateManager,
  evaluatePainIngress,
  isRecord,
  type IntentDocSections,
} from '@principles/core/runtime';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { loadFeatureFlagFromConfig } from '@principles/host-runtime';
import { openSqliteDatabase, safeCloseSqliteDatabase } from '@principles/host-runtime/workspace-database';
import { errorMessage } from '../utils/response.js';
import { READ_BUSY_TIMEOUT_MS } from '../read-busy-timeout.js';

export interface RulehostEscalationCandidate {
  sectionKey: 'nonNegotiables' | 'stopEscalation';
  driftedCount: number;
  intentDocHash: string;
  excerpt: string;
  driftedVerdictIds: string[];
}

export interface IntentEscalateRulehostResult {
  ok: boolean;
  enqueued: boolean;
  taskId?: string;
  reason?: string;
  nextAction?: string;
}

function taskExistsForEscalation(workspaceDir: string, idemKey: string): string | null {
  const stateDbPath = resolveStateDbPath(workspaceDir);
  if (!fs.existsSync(stateDbPath)) return null;
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase(stateDbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    const hasTasks = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
      .get();
    if (!hasTasks) return null;
    const activeTask = db
      .prepare(
        `SELECT task_id FROM tasks
         WHERE input_ref = ? AND status != 'failed'
         LIMIT 1`,
      )
      .get(idemKey);
    if (isRecord(activeTask) && typeof activeTask.task_id === 'string') return activeTask.task_id;
    const hasApprovals = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'approvals'")
      .get();
    const hasArtifacts = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'artifacts'")
      .get();
    if (hasApprovals && hasArtifacts) {
      const approvalRow = db
        .prepare(
          `SELECT t.task_id FROM tasks t
           JOIN artifacts ar ON ar.task_id = t.task_id
           JOIN approvals ap ON ap.artifact_id = ar.artifact_id
           WHERE t.input_ref = ? AND ap.channel = 'code_tool_hook' AND ap.status IN ('pending', 'approved')
           LIMIT 1`,
        )
        .get(idemKey);
      if (isRecord(approvalRow) && typeof approvalRow.task_id === 'string') return approvalRow.task_id;
    }
    return null;
  } catch (err) {
    console.warn(`[IntentEscalationService] failed to check existing escalation task: ${String(err).slice(0, 200)}`);
    return null;
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

function recordEscalationPainAnchor(args: {
  workspaceDir: string;
  idemKey: string;
  sectionKey: 'nonNegotiables' | 'stopEscalation';
  excerpt: string;
  taskId: string;
}): void {
  const trajectoryPath = resolveTrajectoryDbPath(args.workspaceDir);
  if (!fs.existsSync(trajectoryPath)) return;
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase(trajectoryPath, { readonly: false, busyTimeoutMs: 250 });
    const hasPainEvents = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pain_events'")
      .get();
    if (!hasPainEvents) return;
    db.prepare(
      `INSERT OR IGNORE INTO pain_events (
         session_id, source, score, reason, severity, origin, confidence,
         text, canonical_pain_id, runtime_task_id, host_kind, created_at
       ) VALUES ('intent_escalation', 'intent_drift_escalation', 1.0, ?, 'high', 'owner_escalation', 1.0, ?, ?, ?, NULL, ?)`,
    ).run(
      `intent_drift_escalation:${args.sectionKey}`,
      args.excerpt.slice(0, 600),
      args.idemKey,
      args.taskId,
      new Date().toISOString(),
    );
  } catch (err) {
    console.warn(`[IntentEscalationService] failed to record escalation pain anchor: ${String(err).slice(0, 200)}`);
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

/** SPEC-PD-INTENT-ACTIVATION-V2-001 §5.3.2 — per-sectionKey 7-day drifted count >= 2. */
export function listRulehostEscalationCandidatesForWorkspace(args: {
  workspaceDir: string;
  currentContentHash: string;
  sections: IntentDocSections;
}): RulehostEscalationCandidate[] {
  const { workspaceDir, currentContentHash, sections } = args;
  const trajectoryPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(trajectoryPath)) return [];
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase(trajectoryPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idle_audit_intent_verdicts'")
      .get();
    if (!exists) return [];
    const cutoffIso = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const rows: unknown[] = db
      .prepare(
        `SELECT idempotency_key, section_keys_json
         FROM idle_audit_intent_verdicts
         WHERE verdict = 'drifted' AND audited_at >= ?
         ORDER BY audited_at DESC`,
      )
      .all(cutoffIso);
    const idsByKey: Record<'nonNegotiables' | 'stopEscalation', string[]> = {
      nonNegotiables: [],
      stopEscalation: [],
    };
    for (const raw of rows) {
      if (!isRecord(raw)) continue;
      if (typeof raw.idempotency_key !== 'string' || typeof raw.section_keys_json !== 'string') continue;
      try {
        const parsedKeys: unknown = JSON.parse(raw.section_keys_json);
        if (!Array.isArray(parsedKeys)) continue;
        if (parsedKeys.includes('nonNegotiables')) idsByKey.nonNegotiables.push(raw.idempotency_key);
        if (parsedKeys.includes('stopEscalation')) idsByKey.stopEscalation.push(raw.idempotency_key);
      } catch {
        // skip invalid JSON
      }
    }
    const candidates: RulehostEscalationCandidate[] = [];
    for (const sectionKey of ['nonNegotiables', 'stopEscalation'] as const) {
      const verdictIds = idsByKey[sectionKey];
      if (verdictIds.length < 2) continue;
      const idemKey = `intent_rulehost:${sectionKey}:${currentContentHash}`;
      if (taskExistsForEscalation(workspaceDir, idemKey) !== null) continue;
      const excerpt = (sections[sectionKey] ?? '').trim().slice(0, 400);
      candidates.push({
        sectionKey,
        driftedCount: verdictIds.length,
        intentDocHash: currentContentHash,
        excerpt,
        driftedVerdictIds: verdictIds.slice(0, 10),
      });
    }
    return candidates;
  } catch (err) {
    console.warn(`[IntentEscalationService] failed to list RuleHost escalation candidates: ${String(err).slice(0, 200)}`);
    return [];
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

/** SPEC-PD-INTENT-ACTIVATION-V2-001 §5.3.2 — seed governed RuleHost escalation task. */
export async function escalateIntentToRulehostForWorkspace(args: {
  workspaceDir: string;
  sectionKey: 'nonNegotiables' | 'stopEscalation';
  intentDocHash: string;
  excerpt: string;
  driftedVerdictIds?: readonly string[];
}): Promise<IntentEscalateRulehostResult> {
  const { workspaceDir, sectionKey, intentDocHash } = args;
  const trimmedExcerpt = args.excerpt.trim();
  if (trimmedExcerpt.length === 0) {
    return {
      ok: false,
      enqueued: false,
      reason: 'empty_excerpt',
      nextAction: 'Provide a non-empty excerpt describing the rule to escalate.',
    };
  }
  let capEnabled: boolean;
  try {
    capEnabled = loadFeatureFlagFromConfig(workspaceDir, 'code_rule_capability').enabled;
  } catch (err) {
    console.warn(`[IntentEscalationService] failed to read code_rule_capability flag: ${String(err).slice(0, 200)}`);
    capEnabled = false;
  }
  if (!capEnabled) {
    return {
      ok: false,
      enqueued: false,
      reason: 'code_rule_capability_disabled',
      nextAction: 'Enable features.code_rule_capability in .pd/config.yaml before escalating to a hard rule.',
    };
  }
  if (!fs.existsSync(resolveStateDbPath(workspaceDir))) {
    return {
      ok: false,
      enqueued: false,
      reason: 'state_db_not_found',
      nextAction: 'Initialize workspace state.db before escalating to RuleHost.',
    };
  }

  const idemKey = `intent_rulehost:${sectionKey}:${intentDocHash}`;
  const existingActiveTaskId = taskExistsForEscalation(workspaceDir, idemKey);
  if (existingActiveTaskId !== null) {
    return {
      ok: true,
      enqueued: false,
      taskId: existingActiveTaskId,
      reason: 'already_enqueued',
    };
  }

  const driftedIds = [...new Set(args.driftedVerdictIds ?? [])].slice(0, 20);
  const reasonSummary = driftedIds.length > 0
    ? `[intent:${sectionKey}] Escalate Owner intent redline to RuleHost (code_tool_hook; ${driftedIds.length} drifted audit verdict(s): ${driftedIds.slice(0, 5).join(', ')}): ${trimmedExcerpt.slice(0, 400)}`
    : `[intent:${sectionKey}] Escalate Owner intent redline to RuleHost (code_tool_hook): ${trimmedExcerpt.slice(0, 400)}`;
  const ingress = evaluatePainIngress({
    identity: { kind: 'manual_pain_id', painId: idemKey },
    painType: 'principle_deviation',
    source: 'manual',
    reason: reasonSummary,
    score: 90,
    origin: { kind: 'owner_manual', channel: 'external_cli_unbound' },
    correlation: { status: 'unbound', reason: 'external_cli' },
    evidence: { status: 'unavailable', reason: 'not_applicable_unbound' },
  });
  if (ingress.action !== 'submit' && ingress.action !== 'degrade') {
    return {
      ok: false,
      enqueued: false,
      reason: 'ingress_refused',
      nextAction: ingress.action === 'refuse'
        ? ingress.warning
        : 'Could not construct a valid Owner escalation signal.',
    };
  }

  const stateDir = path.join(workspaceDir, '.state');
  const baseTaskHash = crypto.createHash('sha256').update(idemKey).digest('hex').slice(0, 24);
  const manager = new RuntimeStateManager({ workspaceDir, bootstrapIfMissing: false });
  const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir });
  const intakeService = new CandidateIntakeService({ stateManager: manager, ledgerAdapter });
  const submitBridge = new PainSignalBridge({
    stateManager: manager,
    runner: {
      run: () => Promise.reject(new Error('submit_only_bridge_cannot_run_diagnosis')),
    },
    intakeService,
    ledgerAdapter,
    workspaceDir,
  });
  try {
    await manager.initialize();
    const outcome = await manager.withWriteTransaction(async () => {
      const allForKey = await manager.listTasks({ taskKind: 'diagnostician', limit: 200 });
      const matching = allForKey.filter((t) => t.inputRef === idemKey);
      const active = matching.find((t) => t.status !== 'failed');
      if (active) {
        return { enqueued: false as const, taskId: active.taskId };
      }
      const taskId = matching.length === 0
        ? `intent_rh_${baseTaskHash}`
        : `intent_rh_${baseTaskHash}_${matching.length + 1}`;
      const nowIso = new Date().toISOString();
      await submitBridge.submitPainSignal({
        painId: idemKey,
        taskId,
        painType: 'principle_deviation',
        source: 'manual',
        reason: reasonSummary,
        score: 90,
        provenance: ingress.legacy.provenance,
        painIngress: ingress.painIngress,
        anchor: {
          type: 'owner_expectation',
          ref: `intent:${sectionKey}:${intentDocHash.slice(0, 16)}`,
        },
        correctionEvidence: {
          text: trimmedExcerpt.slice(0, 1500),
          occurredAt: nowIso,
          classification: 'owner_statement',
          channel: 'cli_owner_statement',
          visibility: 'post_hoc_owner_clarification',
        },
      });
      return { enqueued: true as const, taskId };
    });
    if (!outcome.enqueued) {
      return {
        ok: true,
        enqueued: false,
        taskId: outcome.taskId,
        reason: 'already_enqueued',
      };
    }
    recordEscalationPainAnchor({
      workspaceDir,
      idemKey,
      sectionKey,
      excerpt: trimmedExcerpt,
      taskId: outcome.taskId,
    });
    return { ok: true, enqueued: true, taskId: outcome.taskId };
  } catch (err) {
    return {
      ok: false,
      enqueued: false,
      reason: 'state_db_error',
      nextAction: `Could not enqueue escalation task: ${errorMessage(err)}`,
    };
  } finally {
    await manager.close().catch(() => undefined);
  }
}
