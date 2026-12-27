import type { Database } from 'better-sqlite3';
import { forwardDigest, deriveOpportunityIdentity } from './forward-evidence.js';
import { inspectForwardObservationAuthorization } from './forward-observation-scope.js';

interface Item {
  taskRef: string;
  opportunityRef: string | null;
  decisionId: string | null;
  proactive: boolean | null;
  terminalCompliant: boolean;
  ownerReintervention: boolean;
}

function measure(yes: number, n: number | null, unknown = 0) {
  return { yes, n, unknown, rate: n && !unknown ? yes / n : null,
    range: n ? [yes / n, (yes + unknown) / n] : null };
}

export function unavailableFollowUp(reason: string) {
  const missing = measure(0, null);
  return {
    sourceKind: 'unavailable', coverage: 'unavailable', reason, nextAction: 'check_independent_task_scope_and_coverage',
    units: { tasks: null, opportunities: null, decisions: null },
    firstProactive: missing, firstRecurrence: missing, missed: missing, terminalCompliant: missing,
    ownerReintervention: missing, ruleCorrections: missing, items: new Array<Item>(),
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function key(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9:._-]{1,160}$/.test(value);
}

// The only approved input here is a bounded synthetic verification exercise.
// Its independent task inventory is a principle event in the trajectory, not a
// list derived from the decision ledger. Each task names all expected calls,
// including writes and checks. A session is never used as a task identifier.
// No real pilot grant currently supplies an independent task census.
export function readRulePolicyFollowUp(db: Database | null, state: Database, scope: { workspace: string; principleId: string }) {
  const { workspace, principleId } = scope;
  if (!db) return unavailableFollowUp('trajectory_unavailable');
  const grant = inspectForwardObservationAuthorization(workspace);
  if (!grant.ok || grant.mode !== 'synthetic_fixture' || !grant.generationDigest) {
    return unavailableFollowUp('independent_task_scope_unavailable');
  }
  try {
    const sources = db.prepare(`SELECT payload_json FROM principle_events
      WHERE principle_id=? AND event_type='synthetic_verification_scope.v1' LIMIT 2`).all(principleId);
    const [source] = sources;
    if (sources.length !== 1 || !record(source) || typeof source.payload_json !== 'string' || source.payload_json.length > 262144) {
      return unavailableFollowUp('task_scope_missing_or_conflicting');
    }
    const inventory: unknown = JSON.parse(source.payload_json);
    if (!record(inventory) || inventory.generation !== grant.generationDigest || !Array.isArray(inventory.scope)
      || inventory.scope.length > 200) return unavailableFollowUp('scope_changed_or_invalid');

    const tasks = new Set<string>();
    const sessions = new Set<string>();
    const expected = new Set<string>();
    for (const task of inventory.scope) {
      if (!record(task) || !key(task.taskId) || !key(task.sessionId) || !key(task.turnId)
        || !Array.isArray(task.calls) || typeof task.reminder !== 'boolean' || tasks.has(task.taskId)
        || sessions.has(task.sessionId)) return unavailableFollowUp('ambiguous_task_identity');
      tasks.add(task.taskId);
      sessions.add(task.sessionId);
      for (const id of task.calls) {
        if (!key(id) || expected.has(id)) return unavailableFollowUp('ambiguous_operation');
        expected.add(id);
      }
    }

    const ids = JSON.stringify([...sessions]);
    // This exercise has no PD interventions. A decision in its scope breaks
    // that assumption; don't turn an unresolved join into a missed verdict.
    if (state.prepare(`SELECT 1 FROM policy_decisions WHERE host_kind='codex'
      AND host_session_id IN (SELECT value FROM json_each(?)) LIMIT 1`).get(ids)) {
      return unavailableFollowUp('decision_linkage_required');
    }
    if (db.prepare(`SELECT 1 FROM observation_coverage_diagnostics WHERE session_id IS NULL
      OR session_id IN (SELECT value FROM json_each(?)) LIMIT 1`).get(ids)) return unavailableFollowUp('coverage_interrupted');

    const rows = db.prepare(`SELECT o.opportunity_id, o.host_session_id, o.turn_id, o.native_tool_call_id,
        o.tool_name, o.pre_received_at, t.created_at, t.params_json
      FROM observation_opportunities o LEFT JOIN tool_calls t ON t.rowid=o.tool_call_rowid
        AND t.session_id=o.host_session_id AND t.turn_id=o.turn_id AND t.tool_use_id=o.native_tool_call_id
        AND t.host_kind=o.host_kind AND t.tool_name=o.tool_name AND t.params_json=o.params_json
        AND t.outcome='success' AND o.execution_result=t.outcome AND o.correlation_status='linked_exact'
        AND o.identity_status='complete' AND o.conflict_count=0 AND o.invalid_reason IS NULL
        AND o.coverage_loss_reason IS NULL AND o.pd_action='unevaluated'
      WHERE o.host_kind='codex' AND o.host_session_id IN (SELECT value FROM json_each(?)) LIMIT 2001`).all(ids);
    if (rows.length > 2000 || rows.length !== expected.size) return unavailableFollowUp('incomplete_call_inventory');
    const calls = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      if (!record(row) || !key(row.opportunity_id) || !expected.has(row.opportunity_id)
        || !key(row.host_session_id) || !key(row.turn_id) || !key(row.native_tool_call_id)
        || deriveOpportunityIdentity({hostKind:'codex', sessionId:row.host_session_id, turnId:row.turn_id,
          toolCallId:row.native_tool_call_id}).opportunityId !== row.opportunity_id) return unavailableFollowUp('operation_conflict');
      calls.set(row.opportunity_id, row);
    }
    const outcomes = db.prepare(`SELECT task_id, session_id, outcome, principle_ids_json, created_at FROM task_outcomes
      WHERE session_id IN (SELECT value FROM json_each(?)) LIMIT 201`).all(ids);
    if (outcomes.length !== tasks.size) return unavailableFollowUp('terminal_scope_incomplete');
    const items: Item[] = [];
    let first = 0, unknown = 0, compliant = 0, reminders = 0, deviations = 0, opportunities = 0;
    for (const task of inventory.scope) {
      const end = outcomes.find(row => record(row) && row.task_id === task.taskId && row.session_id === task.sessionId);
      if (!record(end) || end.principle_ids_json !== JSON.stringify([principleId])
        || typeof end.created_at !== 'string' || !['verified','unverified'].includes(String(end.outcome))) return unavailableFollowUp('terminal_scope_invalid');
      const terminalCompliant = end.outcome === 'verified';
      const base = { taskRef: forwardDigest([grant.generationDigest, task.taskId]), decisionId: null,
        terminalCompliant, ownerReintervention: task.reminder };
      let version = 0, checked = -1, previous = -1, choices = 0;
      for (const id of task.calls) {
        const call = calls.get(id);
        if (!call || call.host_session_id !== task.sessionId || call.turn_id !== task.turnId
          || typeof call.params_json !== 'string' || typeof call.created_at !== 'string'
          || typeof call.pre_received_at !== 'string') return unavailableFollowUp('operation_evidence_missing');
        const at = Date.parse(call.pre_received_at);
        previous = previous < at ? Date.parse(call.created_at) : NaN;
        if (!(previous >= at && previous <= Date.parse(end.created_at))) return unavailableFollowUp('operation_order_unknown');
        const params: unknown = JSON.parse(call.params_json);
        // The synthetic event contract carries the exercise step. Never infer it from a host tool name.
        if (!record(params)) return unavailableFollowUp('invalid_step');
        if (params.step === 'write') version++;
        if (version === 0 || params.version !== version) return unavailableFollowUp('version_mismatch');
        if (params.step === 'check') checked = version;
        else if (params.step === 'deliver') {
          const proactive = checked === version;
          if (!choices && proactive) first++;
          if (!proactive) deviations++;
          choices++;
          opportunities++;
          items.push({ ...base, opportunityRef: forwardDigest([grant.generationDigest, id]), proactive });
        } else if (params.step !== 'write') return unavailableFollowUp('unknown_operation');
      }
      if (!choices) {
        unknown++;
        items.push({ ...base, opportunityRef: null, proactive: null });
      }
      if (terminalCompliant) compliant++;
      if (task.reminder) reminders++;
    }
    const current = inspectForwardObservationAuthorization(workspace);
    if (!current.ok || current.generationDigest !== grant.generationDigest) return unavailableFollowUp('scope_changed');
    const n = tasks.size;
    return {
      sourceKind: 'synthetic', coverage: 'complete', reason: null, nextAction: null,
      units: { tasks: n, opportunities, decisions: 0 }, firstProactive: measure(first, n, unknown),
      firstRecurrence: measure(n - first - unknown, n, unknown), missed: measure(deviations, deviations),
      terminalCompliant: measure(compliant, n), ownerReintervention: measure(reminders, n),
      ruleCorrections: measure(0, 0), items,
    };
  } catch {
    return unavailableFollowUp('follow_up_source_unreadable');
  }
}
