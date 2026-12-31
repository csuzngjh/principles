import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  RuntimeStateManager,
  evaluatePainIngress,
  isRecord,
  persistPendingPainSignal,
  recordPainSignalObservability,
  type PainDetectedData,
  analyzeIntentDocSections,
  parseIntentDocSections,
  type IntentLang,
  type IntentDocSections,
} from '@principles/core/runtime';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { createHostIntentDocReader, loadFeatureFlagFromConfig } from '@principles/host-runtime';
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
  observabilityWarnings?: string[];
}

type EscalationTask = { task_id: string; status: string };
type EscalationState = { taskId: string; reason: 'already_enqueued' | 'terminal' | 'failed' };

function escalationState(db: ReturnType<typeof openSqliteDatabase>, key: string): EscalationState | null {
  const rows: unknown[] = db.prepare("SELECT task_id,status FROM tasks WHERE input_ref=? AND task_kind='diagnostician' ORDER BY created_at DESC,task_id").all(key);
  const tasks: EscalationTask[] = [];
  for (const row of rows) {
    if (!isRecord(row) || typeof row.task_id !== 'string' || typeof row.status !== 'string') throw new Error('intent_task_row_invalid');
    tasks.push({ task_id: row.task_id, status: row.status });
  }
  // Follow actual dependency/parent/source task linkage from each diagnosis,
  // then its PI artifact to the existing approval (never the wrong artifact table).
  for (const task of tasks) {
    const downstream: unknown[] = db.prepare(`
      WITH RECURSIVE descendants(id) AS (
        SELECT ?
        UNION SELECT t.task_id FROM tasks t JOIN descendants d
          WHERE CASE WHEN json_valid(t.diagnostic_json) THEN
            json_extract(t.diagnostic_json,'$.sourceTaskId')=d.id OR
            json_extract(t.diagnostic_json,'$.pi_metadata.parentTaskId')=d.id OR
            EXISTS(SELECT 1 FROM json_each(t.diagnostic_json,'$.pi_metadata.dependencyTaskIds') e WHERE e.value=d.id)
          ELSE 0 END
      )
      SELECT 'approval' AS kind,a.status FROM approvals a JOIN pi_artifacts p ON p.artifact_id=a.artifact_id
      JOIN descendants d ON d.id=p.source_task_id WHERE a.channel='code_tool_hook'
      UNION ALL SELECT 'task',t.status FROM tasks t JOIN descendants d ON d.id=t.task_id
    `).all(task.task_id);
    if (downstream.some(row => isRecord(row) && row.kind === 'approval' && (row.status === 'pending' || row.status === 'approved'))) {
      return { taskId: task.task_id, reason: 'already_enqueued' };
    }
    if (downstream.some(row=>isRecord(row)&&row.kind==='approval')) return { taskId: task.task_id, reason: 'terminal' };
    if (downstream.some(row=>isRecord(row)&&row.kind==='task'&&typeof row.status==='string'&&['pending','leased','retry_wait','needs_human_review'].includes(row.status))) return { taskId: task.task_id, reason: 'already_enqueued' };
    if (task.status !== 'failed') return { taskId: task.task_id, reason: 'terminal' };
  }
  return tasks[0] ? { taskId: tasks[0].task_id, reason: 'failed' } : null;
}

function taskStateForWorkspace(workspaceDir: string, key: string): EscalationState | null {
  const stateDbPath = resolveStateDbPath(workspaceDir);
  if (!fs.existsSync(stateDbPath)) return null;
  const db = openSqliteDatabase(stateDbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
  try { return escalationState(db, key); } finally { safeCloseSqliteDatabase(db); }
}

function intentKey(lang: IntentLang, key: RulehostEscalationCandidate['sectionKey'], hash: string): string {
  return `intent_rulehost:${lang}:${key}:${hash}`;
}

/** Only native/audit intersection rows with current language/version and independent turn identities. */
function provenVerdictIds(args: {
  workspaceDir: string; lang: IntentLang; currentContentHash: string; sectionKey: RulehostEscalationCandidate['sectionKey'];
}): string[] {
  const dbPath = resolveTrajectoryDbPath(args.workspaceDir);
  if (!fs.existsSync(dbPath)) return [];
  const db = openSqliteDatabase(dbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
  try {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('idle_audit_intent_verdicts') WHERE name='coverage_json'").get()) return [];
    const now = new Date();
    const rows: unknown[] = db.prepare(`SELECT idempotency_key,host_kind,session_id,section_keys_json,coverage_json,audited_at
      FROM idle_audit_intent_verdicts WHERE verdict='drifted' AND intent_doc_hash=? AND audited_at>=? AND audited_at<=?
      AND coverage_json IS NOT NULL ORDER BY audited_at DESC,idempotency_key`).all(
      args.currentContentHash, new Date(now.getTime()-7*86400000).toISOString(), now.toISOString());
    const ids: string[] = [], turns = new Set<string>(), events = new Set<string>();
    for (const row of rows) {
      if (!isRecord(row) || typeof row.idempotency_key !== 'string' || !row.idempotency_key
        || !['openclaw','codex','workbuddy'].some(host => host === row.host_kind) || typeof row.session_id !== 'string' || !row.session_id.trim() || row.session_id === 'unknown'
        || typeof row.section_keys_json !== 'string' || typeof row.coverage_json !== 'string') continue;
      try {
        const keys: unknown = JSON.parse(row.section_keys_json), proof: unknown = JSON.parse(row.coverage_json);
        if (!Array.isArray(keys) || !keys.includes(args.sectionKey) || !isRecord(proof) || proof.lang !== args.lang
          || typeof proof.eventId !== 'string' || !proof.eventId || typeof proof.runId !== 'string' || !proof.runId.trim() || proof.runId === 'unknown'
          || !Array.isArray(proof.sectionKeys)) continue;
        const covered = proof.sectionKeys;
        if (!keys.every(k => ['why','desiredOutcome','nonNegotiables','stopEscalation','currentStrategicFocus'].includes(k) && covered.includes(k))
          || covered.length !== new Set(keys).size || new Set(covered).size !== covered.length
          || typeof row.audited_at !== 'string' || !Number.isFinite(Date.parse(row.audited_at))
          || Date.parse(row.audited_at) > now.getTime() || Date.parse(row.audited_at) < now.getTime()-7*86400000) continue;
        const turn = JSON.stringify([row.host_kind,row.session_id,proof.runId]);
        const event = JSON.stringify([row.host_kind,row.session_id,proof.eventId]);
        if (turns.has(turn) || events.has(event)) continue;
        turns.add(turn); events.add(event); ids.push(row.idempotency_key);
      } catch { /* historical or malformed evidence is not a qualifying observation */ }
    }
    return ids;
  } finally { safeCloseSqliteDatabase(db); }
}

export function listRulehostEscalationCandidatesForWorkspace(args: {
  workspaceDir: string; lang: IntentLang; currentContentHash: string; sections: IntentDocSections;
}): RulehostEscalationCandidate[] {
  const candidates: RulehostEscalationCandidate[] = [];
  for (const sectionKey of ['nonNegotiables','stopEscalation'] as const) {
    if (analyzeIntentDocSections(args.sections,args.lang).find(a=>a.key===sectionKey)?.state !== 'authored') continue;
    const verdictIds = provenVerdictIds({...args,sectionKey});
    if (verdictIds.length < 2 || taskStateForWorkspace(args.workspaceDir,intentKey(args.lang,sectionKey,args.currentContentHash)) !== null
      || taskStateForWorkspace(args.workspaceDir,`intent_rulehost:${sectionKey}:${args.currentContentHash}`) !== null) continue;
    candidates.push({ sectionKey, driftedCount: verdictIds.length, intentDocHash: args.currentContentHash,
      excerpt: (args.sections[sectionKey]??'').trim().slice(0,400), driftedVerdictIds: verdictIds.slice(0,10) });
  }
  return candidates;
}

/** SPEC-PD-INTENT-ACTIVATION-V2-001 §5.3.2 — submit a governed assessment of suitability for a RuleHost rule. */
export async function escalateIntentToRulehostForWorkspace(args: {
  workspaceDir: string;
  sectionKey: 'nonNegotiables' | 'stopEscalation';
  intentDocHash: string;
  lang: IntentLang;
  mode: 'manual' | 'audit';
  excerpt: string;
  ownerStatement?: string;
  driftedVerdictIds?: readonly string[];
}): Promise<IntentEscalateRulehostResult> {
  const { workspaceDir, sectionKey, intentDocHash, lang } = args;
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

  const idemKey = intentKey(lang, sectionKey, intentDocHash);
  const driftedIds = [...new Set(args.driftedVerdictIds ?? [])];
  const validateSource = (): string | null => {
    const read = createHostIntentDocReader({workspaceDir,lang}).readIntentDoc();
    if (!read.ok || !read.doc) return 'intent_source_unavailable';
    if (read.doc.contentHash !== intentDocHash || intentDocHash === 'unknown') return 'intent_version_changed';
    const sections = parseIntentDocSections(read.doc.raw);
    if (analyzeIntentDocSections(sections,lang).find(a=>a.key===sectionKey)?.state !== 'authored') return 'intent_section_unavailable';
    const current = sections[sectionKey]?.trim();
    if (trimmedExcerpt !== current && trimmedExcerpt !== current?.slice(0,400)) return 'intent_excerpt_changed';
    if (!loadFeatureFlagFromConfig(workspaceDir,'code_rule_capability').enabled) return 'code_rule_capability_disabled';
    if (args.mode === 'audit') {
      const ids = provenVerdictIds({workspaceDir,lang,currentContentHash:intentDocHash,sectionKey});
      if (driftedIds.length < 2 || driftedIds.length !== args.driftedVerdictIds?.length || driftedIds.some(id=>!ids.includes(id))) return 'intent_audit_evidence_changed';
    } else if (driftedIds.length) return 'intent_manual_has_audit_refs';
    return null;
  };
  const evaluationReason = driftedIds.length > 0
    ? `[intent:${sectionKey}] Evaluate whether Owner intent redline is suitable for a mechanically enforceable RuleHost rule (code_tool_hook; ${driftedIds.length} drifted audit verdict(s): ${driftedIds.slice(0, 5).join(', ')}): ${trimmedExcerpt.slice(0, 400)}`
    : `[intent:${sectionKey}] Evaluate whether Owner intent redline is suitable for a mechanically enforceable RuleHost rule (code_tool_hook): ${trimmedExcerpt.slice(0, 400)}`;
  const reasonSummary = evaluationReason + ' Only recommend a hard rule if the evidence supports an observable trigger and action; otherwise keep a principle or defer.';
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
  try {
    await manager.initialize();
    const outcome = await manager.withWriteTransaction(async () => {
      const invalid = validateSource();
      if (invalid !== null) return { enqueued: false as const, reason: invalid };
      const db = manager.connection.getDb();
      // Hold the existing state.db write transaction across exact read and task insertion.
      const previous = escalationState(db, idemKey);
      if (previous && (previous.reason !== 'failed' || args.mode === 'audit')) return { enqueued: false as const, ...previous };
      // No dual-key write or projection: an unresolved old language-neutral
      // request is explicitly surfaced instead of silently duplicating it.
      const legacy = escalationState(db, `intent_rulehost:${sectionKey}:${intentDocHash}`);
      if (legacy) return { enqueued: false as const, reason: 'legacy_escalation_requires_review', taskId: legacy.taskId };
      const existingCount: unknown = db.prepare("SELECT COUNT(*) FROM tasks WHERE input_ref=? AND task_kind='diagnostician'").pluck().get(idemKey);
      if (typeof existingCount !== 'number' || !Number.isSafeInteger(existingCount)) throw new Error('invalid_escalation_count');
      const taskId = existingCount === 0 ? `intent_rh_${baseTaskHash}` : `intent_rh_${baseTaskHash}_${existingCount + 1}`;
      const nowIso = new Date().toISOString();
      const data: PainDetectedData = {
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
          ref: idemKey,
        },
        ...(args.ownerStatement?.trim() ? { correctionEvidence: {
          text: args.ownerStatement.trim().slice(0, 1500),
          occurredAt: nowIso,
          classification: 'owner_statement',
          channel: 'cli_owner_statement',
          visibility: 'post_hoc_owner_clarification',
        } } : {}),
      };
      await persistPendingPainSignal(manager, data, workspaceDir);
      return { enqueued: true as const, taskId, data };
    });
    if (!outcome.enqueued) {
      return {
        ok: outcome.taskId !== undefined,
        enqueued: false,
        ...(outcome.taskId !== undefined ? { taskId: outcome.taskId } : {}),
        reason: outcome.reason,
        ...(outcome.reason === 'terminal' || outcome.reason === 'failed' || outcome.reason === 'legacy_escalation_requires_review' ? {nextAction:'Open the existing task and its review outcome.'} : {}),
      };
    }
    // The task is the authority. Reuse the standard best-effort Pain
    // projection (including canonical_pain_id dedup and runtime-task relink
    // after an explicit retry). There is no cross-database transaction.
    let warnings: string[];
    try { warnings = recordPainSignalObservability({
      workspaceDir, stateDir, data: outcome.data,
      canonicalPainId: idemKey, runtimeTaskId: outcome.taskId,
    }).warnings; } catch (error) { warnings = [errorMessage(error)]; }
    return {
      ok: true, enqueued: true, taskId: outcome.taskId,
      ...(warnings.length > 0 ? { observabilityWarnings: warnings } : {}),
    };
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
