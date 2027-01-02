#!/usr/bin/env node
// PD Observatory — live extraction worker (runs in a short-lived child process).
//
// Invariants:
//   - os.tmpdir() must resolve inside PD_OBSERVATORY_TMP_ROOT (the parent-owned
//     managed temp root); otherwise aborts before touching any source.
//   - Production SQLite files are NEVER opened with SQLite. Both workspace DBs
//     (and Codex host logs_2.sqlite for load evidence) are read through
//     `snapshotPair` / `stageWalSnapshot` WAL-safe staged copies only.
//   - Every SQLite handle is closed BEFORE staged copies are disposed.
//   - Only whitelisted non-sensitive columns are selected; free text, command
//     strings, error messages and params are NEVER emitted — only enums, counts,
//     timestamps and stable redacted tokens/hashes.
//   - Real source rows come from real queries; no synthetic rows, no invented
//     timestamps, no invented loading receipts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { snapshotPair } from './pipeline-funnel-snapshot.mjs';
import { stageWalSnapshot } from '@principles/core/runtime/pain-recall';
import * as storagePaths from '@principles/core/runtime/storage-paths';
import { locateCodexTranscriptByRolloutIdentity } from '../../packages/host-runtime/dist/codex-transcript-locate.js';
import { auditFiles } from './pd-observatory.mjs';
import { collectNativeLoadEvidence, collectCodexWindowHookStats } from './observatory-load-evidence.mjs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const MAX_QUERY_ROWS = 20000;
const sha256 = (v) => createHash('sha256').update(String(v)).digest('hex');
const tok = (v, max = 120) => {
  const s = v === null || v === undefined ? '' : String(v);
  if (s.length >= 1 && s.length <= max && /^[\w.:@+-]+$/.test(s)) return s;
  return `t${sha256(s || 'empty').slice(0, 20)}`;
};
const iso = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const inWin = (isoStr, win) => Boolean(isoStr && isoStr >= win.from && isoStr < win.until);
const tableExists = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name));
const countQ = (db, sql, ...params) => Number(db.prepare(sql).get(...params)?.n ?? 0);

const IDLE_OUTCOMES = new Set([
  'inbox_candidate', 'no_deviation', 'no_finding', 'in_flight', 'completion_unconfirmed',
  'no_active_principles', 'missing_injection_event', 'missing_injection_evidence',
  'missing_immutable_principle_version', 'no_evidence', 'no_logs', 'gsa_table_absent',
  'llm_failed', 'model_failed', 'model_unavailable', 'provider_rate_limited',
  'provider_unavailable', 'provider_failed', 'adapter_failed', 'auditor_error',
  'execution_unknown', 'timeout', 'timed_out', 'preflight_timeout', 'invalid_output',
  'parse_rejected', 'uncertain_judgments', 'adapter_cancelled', 'cancelled', 'other',
  'inconclusive:no_evidence', 'inconclusive:no_active_principles', 'inconclusive:missing_injection_event',
  'inconclusive:missing_immutable_principle_version', 'inconclusive:no_logs',
  'inconclusive:missing_state_db', 'inconclusive:activation_lifecycle_overwritten_or_out_of_window',
  'inconclusive:verification_error', 'inconclusive:injection_association_unproven', 'inconclusive:uncertain_judgments',
]);

function configRefFor(workspace) {
  // Non-sensitive config fingerprint: hash only selected non-secret field names/flags.
  try {
    const raw = fs.readFileSync(path.join(workspace, '.pd', 'config.yaml'), 'utf8');
    const runtimeProfile = /defaultRuntime:\s*([^\s#]+)/.exec(raw)?.[1] ?? 'none';
    const internalCount = (raw.match(/^\s{4}[a-zA-Z]+:\s*\n\s{6}enabled:\s*true/gm) || []).length;
    return tok(`cfg-${sha256(`${runtimeProfile}:${internalCount}`).slice(0, 16)}`);
  } catch {
    return tok('cfg-unknown');
  }
}

function readLiveness(workspace, host) {
  try {
    const p = path.join(workspace, '.state', `${host}-worker-liveness.json`);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function verifyCodexWorkspaceRollouts({ codexHome, sdb, tdb, win, samplingIso }) {
  // OBS-01: production locator execution + independent disk enumeration (auditFiles).
  const rows = [];
  if (!tdb || !tableExists(tdb, 'governance_transcript_checkpoints')) return { rows, truncated: false, empty: true };
  const cps = tdb.prepare('SELECT rollout_identity, byte_offset, last_ordinal, last_degradation_reason, updated_at FROM governance_transcript_checkpoints ORDER BY updated_at DESC LIMIT 16').all();
  for (const cp of cps) {
    const rid = String(cp.rollout_identity ?? '');
    if (!rid) continue;
    let loc;
    try { loc = locateCodexTranscriptByRolloutIdentity(codexHome, rid); } catch { loc = { ok: false, reason: 'lookup_threw' }; }
    const indep = auditFiles(codexHome, rid);
    const atCandidate = iso(cp.updated_at);
    const at = inWin(atCandidate, win) ? atCandidate : samplingIso;
    const base = { at, session: tok(rid), offset: Number.isSafeInteger(Number(cp.byte_offset)) ? Number(cp.byte_offset) : 0, source: 'pd_record' };
    if (loc.ok) {
      // A live transcript located cleanly is NOT a warning: OBS-01's `other`
      // bucket counts toward warningEvents, so feeding ordinary live presence
      // rows would fabricate warning volume (verified false-positive mode).
      // Only emit a row when a durable missing-degradation hint is recorded on
      // the checkpoint; otherwise omit (normal non-warning).
      if (typeof cp.last_degradation_reason === 'string' && cp.last_degradation_reason.includes('missing')) {
        rows.push({
          ...base, reason: 'missing', file: 'live', independentFile: indep,
          processingEnabled: true, activeReadable: true, archivedAfterWarning: false,
        });
      }
    } else if (loc.reason === 'catch_up_transcript_archived') {
      const repeatWarnings = inWin(atCandidate, win) ? 0 : 0;
      rows.push({
        ...base,
        reason: 'archive_handled',
        file: 'archived',
        independentFile: indep,
        lookup: 'catch_up_transcript_archived',
        repeatWarnings,
      });
    } else if (loc.reason === 'catch_up_transcript_ambiguous') {
      rows.push({
        ...base,
        reason: 'other',
        file: 'ambiguous',
        independentFile: indep,
        processingEnabled: true,
        activeReadable: false,
      });
    } else {
      // missing / lookup_exhausted / sessions_root_missing
      rows.push({
        ...base,
        reason: loc.reason === 'catch_up_transcript_missing' ? 'missing' : 'other',
        file: loc.reason === 'catch_up_transcript_missing' ? 'absent' : 'unknown',
        independentFile: indep,
        processingEnabled: true,
        activeReadable: indep === 'live',
      });
    }
  }
  return { rows, truncated: false, checkpointCount: cps.length };
}

async function runMain(reqPath) {
  const req = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
  const { workspace, host, window: win, checks } = req;
  const expectedTmp = process.env.PD_OBSERVATORY_TMP_ROOT;
  if (!expectedTmp) throw new Error('tmp_root_missing');
  const realExpected = fs.realpathSync.native(expectedTmp);
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const relTmp = path.relative(realExpected, realTmp);
  if (!(realTmp === realExpected || (relTmp !== '' && !relTmp.startsWith('..') && !path.isAbsolute(relTmp)))) {
    throw new Error('tmpdir_mismatch');
  }
  const samplingIso = iso(Math.min(Date.now(), Date.parse(win.until) - 1000));

  const stateDb = storagePaths.resolveStateDbPath(workspace);
  const trajectoryDb = storagePaths.resolveTrajectoryDbPath(workspace);
  const stateExists = fs.existsSync(stateDb);
  const trajExists = fs.existsSync(trajectoryDb);
  const rowsByCheck = Object.fromEntries(checks.map((c) => [c, []]));
  const checkComplete = Object.fromEntries(checks.map((c) => [c, true]));
  const notes = [];
  const markIncomplete = (checkId, code) => {
    if (!(checkId in checkComplete)) return;
    if (checkComplete[checkId] !== false || !notes.some((n) => n.startsWith(`${checkId}:`))) {
      notes.push(`${checkId}:${code}`);
    }
    checkComplete[checkId] = false;
  };
  let unlinkedGateEvents = 0;
  if (!stateExists) notes.push('state_db_missing');
  if (!trajExists) notes.push('trajectory_db_missing');
  let snapshotMeta = { statePresent: stateExists, trajectoryPresent: trajExists };
  const aggregateSignals = {};

  let pair = null;
  let singleState = null;
  let singleTraj = null;
  let sdb = null;
  let tdb = null;
  try {
    if (stateExists && trajExists) {
      try {
        pair = snapshotPair(stateDb, trajectoryDb);
        snapshotMeta = {
          ...snapshotMeta,
          stateCapturedAt: pair.state.staged.capturedAt,
          trajectoryCapturedAt: pair.trajectory.staged.capturedAt,
          skewMs: pair.skewExceededMs,
          skewRetried: pair.skewRetried,
        };
        sdb = new Database(pair.state.staged.stagedDbPath, { readonly: true, fileMustExist: true });
        tdb = new Database(pair.trajectory.staged.stagedDbPath, { readonly: true, fileMustExist: true });
        if (pair.skewExceededMs > 5000) {
          snapshotMeta.skewTooLarge = true;
          for (const c of checks) {
            if (!(c === 'OBS-01' && host !== 'codex')) markIncomplete(c, `snapshot_skew_exceeded_${pair.skewExceededMs}ms`);
          }
        }
      } catch (err) {
        snapshotMeta.snapshotFailed = String(err && err.message ? err.message : 'snapshot_failed').slice(0, 120);
        try { if (sdb) sdb.close(); } catch {}
        try { if (tdb) tdb.close(); } catch {}
        sdb = null;
        tdb = null;
        for (const c of checks) {
          if (!(c === 'OBS-01' && host !== 'codex')) markIncomplete(c, 'snapshot_or_open_failed');
        }
      }
    } else {
      // Single-DB case: still stage and read whichever DB exists so checks that
      // depend ONLY on that DB are not penalized, while checks needing the
      // missing DB are marked incomplete.
      snapshotMeta.missingSources = [
        ...(stateExists ? [] : ['state.db']),
        ...(trajExists ? [] : ['trajectory.db']),
      ];
      if (stateExists) {
        try {
          singleState = stageWalSnapshot(stateDb, ['.pd', 'state.db']);
          if (singleState && singleState.ok) {
            sdb = new Database(singleState.stagedDbPath, { readonly: true, fileMustExist: true });
            snapshotMeta.stateCapturedAt = singleState.capturedAt;
          } else {
            snapshotMeta.stateSnapshotFailed = singleState?.reason ?? 'staging_failed';
          }
        } catch { snapshotMeta.stateSnapshotFailed = 'staging_threw'; }
      }
      if (trajExists) {
        try {
          singleTraj = stageWalSnapshot(trajectoryDb, ['.state', 'trajectory.db']);
          if (singleTraj && singleTraj.ok) {
            tdb = new Database(singleTraj.stagedDbPath, { readonly: true, fileMustExist: true });
            snapshotMeta.trajectoryCapturedAt = singleTraj.capturedAt;
          } else {
            snapshotMeta.trajectorySnapshotFailed = singleTraj?.reason ?? 'staging_failed';
          }
        } catch { snapshotMeta.trajectorySnapshotFailed = 'staging_threw'; }
      }
    }

    const configRef = configRefFor(workspace);

    // OBS-01 (Codex file protocol) — non-Codex hosts are legitimately not_applicable.
    if (checks.includes('OBS-01')) {
      if (host !== 'codex') {
        checkComplete['OBS-01'] = true;
        rowsByCheck['OBS-01'] = [];
      } else if (!tdb || !tableExists(tdb, 'governance_transcript_checkpoints')) {
        markIncomplete('OBS-01', !tdb ? 'trajectory_db_unavailable' : 'table_governance_transcript_checkpoints_missing');
      } else {
        try {
          const r = verifyCodexWorkspaceRollouts({ codexHome: path.join(os.homedir(), '.codex'), sdb, tdb, win, samplingIso });
          rowsByCheck['OBS-01'] = r.rows.map((row) => {
            const clean = { ...row };
            if (clean.reason !== 'archive_handled') { delete clean.lookup; delete clean.repeatWarnings; }
            return clean;
          });
          if (r.rows.length === 0) notes.push('OBS-01:no_checkpoints_in_source');
        } catch {
          markIncomplete('OBS-01', 'read_failed');
        }
      }
    }

    // OBS-02 (idle-turn audit; workspace-scoped table without host_kind column)
    if (checks.includes('OBS-02')) {
      if (!tdb || !tableExists(tdb, 'idle_audit_outcomes')) {
        markIncomplete('OBS-02', !tdb ? 'trajectory_db_unavailable' : 'table_idle_audit_outcomes_missing');
      } else {
        try {
          const outRows = tdb.prepare('SELECT idempotency_key, outcome, audited_at, execution_stage, budget_reserved, adapter_started, transport_attempts FROM idle_audit_outcomes WHERE audited_at >= ? AND audited_at < ? ORDER BY audited_at ASC LIMIT ?').all(win.from, win.until, MAX_QUERY_ROWS + 1);
          if (outRows.length > MAX_QUERY_ROWS) { outRows.length = MAX_QUERY_ROWS; markIncomplete('OBS-02', 'rows_truncated'); }
          const verdicts = [];
          const addVerdicts = (table, target) => {
            if (!tableExists(tdb, table)) return;
            const vr = tdb.prepare(`SELECT idempotency_key, verdict, audited_at FROM ${table} WHERE audited_at >= ? AND audited_at < ? LIMIT ?`).all(win.from, win.until, MAX_QUERY_ROWS);
            for (const v of vr) {
              if (!v.idempotency_key || !v.verdict) continue;
              const at = iso(v.audited_at);
              if (!inWin(at, win)) continue;
              verdicts.push({ kind: 'verdict', at, auditKey: tok(v.idempotency_key), verdict: tok(v.verdict), target, source: 'pd_record' });
            }
          };
          addVerdicts('idle_audit_principle_verdicts', 'principle');
          addVerdicts('idle_audit_intent_verdicts', 'intent');
          const mapped = [];
          for (const o of outRows) {
            if (!o.idempotency_key || !IDLE_OUTCOMES.has(o.outcome)) { markIncomplete('OBS-02', 'unmapped_or_missing_outcome'); continue; }
            const at = iso(o.audited_at);
            if (!inWin(at, win)) continue;
            mapped.push({
              kind: 'outcome', at, auditKey: tok(o.idempotency_key), outcome: o.outcome, configRef,
              source: 'pd_record',
              ...(o.adapter_started === null ? {} : { adapterStarted: o.adapter_started === 1 }),
              ...(o.budget_reserved === null ? {} : { budgetReserved: o.budget_reserved === 1 }),
              ...(o.transport_attempts === null || o.transport_attempts === undefined ? {} : { transportAttempts: Number(o.transport_attempts) }),
              ...(o.execution_stage === 'completed' || o.execution_stage === 'complete' ? { executionStage: 'complete' } : o.execution_stage === 'completion_unconfirmed' ? { executionStage: 'completion_unconfirmed' } : {}),
              ...(o.outcome === 'invalid_output' ? { invalidKind: 'unknown' } : {}),
            });
          }
          rowsByCheck['OBS-02'] = [...mapped, ...verdicts];
        } catch {
          markIncomplete('OBS-02', 'read_failed');
          rowsByCheck['OBS-02'] = [];
        }
      }
    }

    // Shared policy_decisions reader — strictly scoped to THIS host's host_kind.
    let policyCache = null;
    const getPolicyRows = (checkId) => {
      if (!sdb || !tableExists(sdb, 'policy_decisions')) {
        markIncomplete(checkId, !sdb ? 'state_db_unavailable' : 'table_policy_decisions_missing');
        return null;
      }
      if (policyCache) {
        if (!policyCache.ok) { markIncomplete(checkId, policyCache.reason); return null; }
        return policyCache.rows;
      }
      try {
        const rows = sdb.prepare('SELECT decision_id, rule_id, activation_id, artifact_id, mode, expr_result, conclusion, host_session_id, trace_json, decided_at FROM policy_decisions WHERE host_kind = ? AND decided_at >= ? AND decided_at < ? ORDER BY decided_at ASC LIMIT ?').all(host, win.from, win.until, MAX_QUERY_ROWS + 1);
        if (rows.length > MAX_QUERY_ROWS) {
          rows.length = MAX_QUERY_ROWS;
          policyCache = { ok: false, reason: 'policy_rows_truncated', rows };
          markIncomplete(checkId, 'policy_rows_truncated');
          return null;
        }
        policyCache = { ok: true, rows };
        return rows;
      } catch {
        policyCache = { ok: false, reason: 'policy_read_failed', rows: [] };
        markIncomplete(checkId, 'policy_read_failed');
        return null;
      }
    };

    if (checks.includes('OBS-03')) {
      const policyRows = getPolicyRows('OBS-03');
      if (policyRows) {
        const out = [];
        for (const p of policyRows) {
          const at = iso(p.decided_at);
          if (!inWin(at, win)) continue;
          if (!p.decision_id || !p.rule_id || !p.activation_id || !p.host_session_id) { markIncomplete('OBS-03', 'identity_incomplete_rows'); continue; }
          if (!['live', 'shadow', 'challenger'].includes(p.mode)) { markIncomplete('OBS-03', 'unexpected_mode_rows'); continue; }
          let unknownFacts = [];
          try {
            const t = JSON.parse(p.trace_json ?? '{}');
            if (Array.isArray(t?.unknownFacts)) {
              unknownFacts = t.unknownFacts.slice(0, 64).filter((x) => x && x.id).map((x) => ({ id: tok(x.id), reason: tok(x.reason ?? 'unspecified') }));
            }
          } catch { /* malformed trace: tracePresent=false */ }
          let traceOk = true;
          try { if (p.trace_json !== null) JSON.parse(p.trace_json); } catch { traceOk = false; }
          out.push({
            at, decisionId: tok(p.decision_id), version: tok(p.artifact_id || p.activation_id), rule: tok(p.rule_id),
            activation: tok(p.activation_id), evalPoint: 'pre_tool_use', mode: p.mode,
            exprResult: ['true', 'false', 'unknown', 'missing'].includes(p.expr_result) ? p.expr_result : 'missing',
            session: tok(p.host_session_id), tracePresent: p.trace_json !== null && traceOk, unknownFacts, source: 'pd_record',
          });
        }
        rowsByCheck['OBS-03'] = out;
      }
    }

    // OBS-04 (gate decision vs execution/post conflict) — both state.db policy
    // context and trajectory opportunities must exist and be read for THIS host.
    if (checks.includes('OBS-04')) {
      const oppTableOk = Boolean(tdb && tableExists(tdb, 'observation_opportunities'));
      if (!oppTableOk) markIncomplete('OBS-04', !tdb ? 'trajectory_db_unavailable' : 'table_observation_opportunities_missing');
      const policyRows = getPolicyRows('OBS-04');
      if (oppTableOk && policyRows) {
        try {
          const decByCall = new Map();
          for (const p of policyRows) decByCall.set(`${p.host_session_id}|${p.rule_id}`, p.mode);
          const opps = tdb.prepare(`SELECT opportunity_id, host_session_id, turn_id, native_tool_call_id, tool_name, params_digest,
              pd_action, execution_state, execution_result, conflict_count, winning_rule_id, pre_received_at, created_at, identity_status
            FROM observation_opportunities WHERE host_kind = ? AND COALESCE(pre_received_at, created_at) >= ? AND COALESCE(pre_received_at, created_at) < ? ORDER BY created_at ASC LIMIT ?`).all(host, win.from, win.until, MAX_QUERY_ROWS + 1);
          if (opps.length > MAX_QUERY_ROWS) { opps.length = MAX_QUERY_ROWS; markIncomplete('OBS-04', 'opportunities_truncated'); }
          const out = [];
          for (const o of opps) {
            const at = iso(o.pre_received_at || o.created_at);
            if (!inWin(at, win)) continue;
            if (!o.host_session_id || !o.turn_id || !o.native_tool_call_id || !o.tool_name) {
              unlinkedGateEvents += o.pd_action === 'deny' || o.pd_action === 'allow' ? 1 : 0;
              continue;
            }
            const base = {
              at, session: tok(o.host_session_id), turn: tok(o.turn_id), call: tok(o.native_tool_call_id),
              tool: tok(o.tool_name), paramsRef: tok(o.params_digest || 'params0'), source: 'pd_record',
              ...(o.winning_rule_id ? { rule: tok(o.winning_rule_id) } : {}),
            };
            if (o.pd_action === 'deny' || o.pd_action === 'allow') {
              const m = decByCall.get(`${o.host_session_id}|${o.winning_rule_id}`);
              out.push({
                ...base, kind: o.pd_action,
                mode: m === 'shadow' || m === 'challenger' ? m : 'live',
                winner: true, turnEnd: false,
                eventId: tok(`g_${o.opportunity_id}`),
              });
            }
            if (o.execution_state === 'executed' && (o.execution_result === 'success' || o.execution_result === 'failure')) {
              out.push({ ...base, kind: o.execution_result === 'success' ? 'post_success' : 'post_failure', eventId: tok(`p_${o.opportunity_id}`) });
            }
            if (Number(o.conflict_count) > 0) {
              out.push({ ...base, kind: 'conflict', eventId: tok(`c_${o.opportunity_id}`) });
            }
          }
          rowsByCheck['OBS-04'] = out;
        } catch {
          markIncomplete('OBS-04', 'read_failed');
          rowsByCheck['OBS-04'] = [];
        }
      }
    }

    // OBS-05 (task progress vs legitimate wait; workspace-scoped tasks table)
    if (checks.includes('OBS-05')) {
      if (!sdb || !tableExists(sdb, 'tasks')) {
        markIncomplete('OBS-05', !sdb ? 'state_db_unavailable' : 'table_tasks_missing');
      } else {
        try {
          const hasRuns = tableExists(sdb, 'runs');
          const lastRunSub = hasRuns ? `(SELECT run_id FROM runs r WHERE r.task_id = t.task_id ORDER BY r.updated_at DESC LIMIT 1)` : 'NULL';
          const tasks = sdb.prepare(`SELECT t.task_id, t.status, t.attempt_count, t.lease_owner, t.lease_expires_at, t.lease_generation, t.updated_at, ${lastRunSub} AS last_run_id
            FROM tasks t WHERE t.status != 'succeeded' OR t.updated_at >= ? LIMIT ?`).all(win.from, MAX_QUERY_ROWS + 1);
          if (tasks.length > MAX_QUERY_ROWS) { tasks.length = MAX_QUERY_ROWS; markIncomplete('OBS-05', 'tasks_truncated'); }
          const out = [];
          const live = readLiveness(workspace, host);
          if (live && live.lastCycleCompletedAt) {
            const at = iso(live.lastCycleCompletedAt);
            if (inWin(at, win)) {
              out.push({
                kind: 'cycle', cycleId: tok(`cyc_${live.cycleId || at}`), at,
                consumerEnabled: true, workspaceOwned: true, schedulingActive: live.lastCycleDriver === 'service_host', source: 'pd_record',
              });
            }
          }
          for (const t of tasks) {
            if (!t.task_id) { markIncomplete('OBS-05', 'task_identity_missing'); continue; }
            const rawAt = iso(t.updated_at);
            const isLiveInventory = t.status !== 'succeeded';
            const at = isLiveInventory && !inWin(rawAt, win) ? samplingIso : rawAt;
            if (!inWin(at, win)) continue;
            const status = String(t.status);
            const r = {
              kind: 'observation', at, taskId: tok(t.task_id), state: tok(status),
              eligible: status === 'pending', attempts: Number.isSafeInteger(t.attempt_count) ? t.attempt_count : 0,
              progressMarker: tok(`${status}:${t.attempt_count ?? 0}:${t.lease_generation ?? 0}`),
              objectRef: tok(t.task_id), source: 'pd_record',
            };
            if (t.last_run_id) r.runId = tok(t.last_run_id);
            if (status === 'needs_human_review') r.waitReason = 'owner';
            if (t.lease_owner && t.lease_expires_at) {
              const exp = iso(t.lease_expires_at);
              if (exp) r.lease = { generation: Number(t.lease_generation) || 0, expiresAt: exp };
            }
            out.push(r);
          }
          rowsByCheck['OBS-05'] = out;
        } catch {
          markIncomplete('OBS-05', 'read_failed');
          rowsByCheck['OBS-05'] = [];
        }
      }
    }

    // OBS-06 (scheduling + ingress reconciliation): our extractor currently has
    // NO verified per-call native ingress source for mandatory hook obligations
    // (rollout code-mode subcalls are not 1:1 hook events; hook_timing lacks call
    // ids). Emitting [] with complete=true would mislabel a CAPABILITY GAP as
    // "verified zero real opportunities". Mark OBS-06 incomplete explicitly so
    // the engine reports unknown/coverage_incomplete instead of not_applicable.
    if (checks.includes('OBS-06')) {
      rowsByCheck['OBS-06'] = [];
      markIncomplete('OBS-06', 'capability_unavailable_no_verified_ingress_source');
    }

    // Independent aggregate signals for investigator triage (pure SQL counts,
    // scoped to THIS host's host_kind — never mixed across hosts in one workspace).
    if (tdb) {
      try {
        if (tableExists(tdb, 'observation_coverage_diagnostics')) {
          const orphanExpr = "json_extract(source_event_identity_json, '$.toolCallRowid')";
          const orphanSummary = tdb.prepare(`SELECT COUNT(*) AS totalDiag, COUNT(DISTINCT ${orphanExpr}) AS distinctPosts FROM observation_coverage_diagnostics WHERE host_kind = ? AND diagnostic_kind = 'orphan_post_tool_call' AND created_at >= ? AND created_at < ?`).get(host, win.from, win.until);
          const maxPerPost = tdb.prepare(`SELECT COALESCE(MAX(n), 0) AS m FROM (SELECT COUNT(*) AS n FROM observation_coverage_diagnostics WHERE host_kind = ? AND diagnostic_kind = 'orphan_post_tool_call' AND created_at >= ? AND created_at < ? GROUP BY ${orphanExpr})`).get(host, win.from, win.until);
          const surplus = tdb.prepare(`SELECT COALESCE(SUM(n - 1), 0) AS s, SUM(CASE WHEN n > 1 THEN 1 ELSE 0 END) AS multiPosts FROM (SELECT COUNT(*) AS n FROM observation_coverage_diagnostics WHERE host_kind = ? AND diagnostic_kind = 'orphan_post_tool_call' AND created_at >= ? AND created_at < ? GROUP BY ${orphanExpr})`).get(host, win.from, win.until);
          const topKinds = tdb.prepare('SELECT diagnostic_kind AS kind, COUNT(*) AS n FROM observation_coverage_diagnostics WHERE host_kind = ? AND created_at >= ? AND created_at < ? GROUP BY diagnostic_kind ORDER BY n DESC LIMIT 8').all(host, win.from, win.until);
          const totalDiag = Number(orphanSummary?.totalDiag ?? 0);
          const distinctPosts = Number(orphanSummary?.distinctPosts ?? 0);
          aggregateSignals.coverageDiagnostics = {
            scopeHost: host,
            orphanPostDiagRows: totalDiag,
            orphanDistinctPostRows: distinctPosts,
            // Exact number of diagnostics BEYOND the first for each Post inside
            // this window (attributable to repeated writes within the window).
            orphanExtraDiagRows: Number(surplus?.s ?? Math.max(0, totalDiag - distinctPosts)),
            // Number of Posts in this window that produced >1 diagnostic (i.e.
            // were actually replayed AND still produced duplicate diagnostics).
            orphanPostsWithMultipleDiagnostics: Number(surplus?.multiPosts ?? 0),
            // Context metric only — max=1 alone NEVER proves a fix, because a
            // window with zero replays also has max=1.
            orphanMaxDiagnosticsPerPost: Number(maxPerPost?.m ?? 0),
            topDiagnosticKinds: topKinds,
          };
        } else {
          notes.push('aggregate:coverage_diagnostics_table_absent');
        }
        if (tableExists(tdb, 'observation_opportunities')) {
          aggregateSignals.opportunityActions = tdb.prepare('SELECT host_kind AS host, pd_action AS action, COUNT(*) AS n FROM observation_opportunities WHERE host_kind = ? AND created_at >= ? AND created_at < ? GROUP BY host_kind, pd_action ORDER BY n DESC').all(host, win.from, win.until);
        }
      } catch {
        notes.push('aggregate_signals_partial');
      }
    }

    // OBS-07 (mandatory delivery / gate opportunities) — live policy_decisions
    // gate edge + intervention_evidence_records delivery edge, host-scoped.
    if (checks.includes('OBS-07')) {
      const policyRows = getPolicyRows('OBS-07');
      if (!sdb || !tableExists(sdb, 'intervention_evidence_records')) {
        markIncomplete('OBS-07', !sdb ? 'state_db_unavailable' : 'table_intervention_evidence_records_missing');
      } else if (policyRows) {
        try {
          const out = [];
          for (const p of policyRows) {
            if (p.mode !== 'live') continue;
            const at = iso(p.decided_at);
            if (!inWin(at, win)) continue;
            if (!p.rule_id || !p.decision_id || !p.activation_id || !p.host_session_id) continue;
            const conclusion = String(p.conclusion ?? '');
            out.push({
              edge: 'gate', at, objectRef: tok(p.rule_id), opportunityId: tok(p.decision_id),
              session: tok(p.host_session_id), version: tok(p.artifact_id || p.activation_id), activation: tok(p.activation_id),
              rule: tok(p.rule_id), finalSelected: true, evaluated: true,
              decision: conclusion === 'block' ? 'deny' : conclusion === 'unknown' ? 'unknown' : 'allow',
              source: 'pd_record',
            });
          }
          const dels = sdb.prepare(`SELECT evidence_id, principle_id, activation_id, delivery_key, native_refs_json, occurred_at
            FROM intervention_evidence_records WHERE record_kind = 'delivery' AND occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at ASC LIMIT ?`).all(win.from, win.until, 8000);
          const artByAct = new Map();
          if (tableExists(sdb, 'activations')) {
            for (const a of sdb.prepare('SELECT activation_id, artifact_id FROM activations').all()) artByAct.set(String(a.activation_id), a.artifact_id);
          }
          for (const d of dels) {
            const at = iso(d.occurred_at);
            if (!inWin(at, win) || !d.principle_id || !d.activation_id) continue;
            let sessionId = null;
            try { sessionId = JSON.parse(d.native_refs_json ?? '{}')?.sessionId ?? null; } catch {}
            out.push({
              edge: 'delivery', at, objectRef: tok(d.principle_id), opportunityId: tok(d.delivery_key || d.evidence_id),
              session: tok(sessionId || `sess_${sha256(d.evidence_id).slice(0, 10)}`), version: tok(artByAct.get(String(d.activation_id)) || d.activation_id),
              activation: tok(d.activation_id), finalSelected: true, delivered: true, source: 'pd_record',
            });
          }
          rowsByCheck['OBS-07'] = out;
        } catch {
          markIncomplete('OBS-07', 'read_failed');
          rowsByCheck['OBS-07'] = [];
        }
      }
    }
  } finally {
    try { if (sdb) sdb.close(); } catch {}
    try { if (tdb) tdb.close(); } catch {}
    if (pair) {
      try { pair.state.staged.dispose(); } catch {}
      try { pair.trajectory.staged.dispose(); } catch {}
    }
    try { singleState?.dispose?.(); } catch {}
    try { singleTraj?.dispose?.(); } catch {}
  }

  // Loading evidence (host native logs) — collected AFTER main snapshots are disposed.
  const scopeRef = `w${sha256(JSON.stringify([req.workspaceRef, host])).slice(0, 16)}`;
  const loadEv = collectNativeLoadEvidence({ host, scopeRef, Database, stageWalSnapshot });

  let installedVersion = null;
  try {
    const active = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.pd', 'active.json'), 'utf8'));
    installedVersion = typeof active.productVersion === 'string' ? active.productVersion : null;
  } catch { /* unknown */ }

  const versions = {
    installedVersion,
    loadedByHost: loadEv.loadedByHost,
  };
  const nativeReceipts = loadEv.nativeReceipts;

  const observedSignals = {};
  Object.assign(observedSignals, aggregateSignals);
  if (host === 'codex') {
    const hookStats = collectCodexWindowHookStats({ Database, stageWalSnapshot, fromMs: Date.parse(win.from), toMs: Date.parse(win.until) });
    if (hookStats) observedSignals.codexHookTimingWindow = hookStats;
  }

  // Raw extraction pair completeness (false if either DB is absent), while
  // per-check checkComplete drives report state & coverage.status granularity.
  const overallComplete = stateExists && trajExists && checks.every((c) => checkComplete[c] === true);
  const result = {
    ok: true,
    rowsByCheck,
    unlinkedGateEvents,
    complete: overallComplete,
    checkComplete,
    independent: false,
    versions,
    nativeReceipts,
    meta: {
      snapshot: snapshotMeta,
      loadAvailability: loadEv.availability,
      observedSignals,
      childMaxRssKiB: process.resourceUsage().maxRSS,
      notes,
      liveness: (() => {
        const l = readLiveness(workspace, host);
        if (!l) return { present: false };
        return {
          present: true, lastCycleMode: l.lastCycleMode ?? null, lastCycleDriver: l.lastCycleDriver ?? null,
          lastCycleCompletedAt: iso(l.lastCycleCompletedAt), lastCycleDurationMs: Number(l.lastCycleDurationMs) || null,
        };
      })(),
    },
  };
  process.stdout.write(JSON.stringify(result) + '\n');
}

const argv = process.argv.slice(2);
const idx = argv.indexOf('--input');
if (idx < 0 || !argv[idx + 1]) {
  process.stdout.write(JSON.stringify({ ok: false, reason: 'missing_input_arg' }) + '\n');
} else {
  try {
    await runMain(argv[idx + 1]);
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, reason: err && err.message === 'tmpdir_mismatch' ? 'tmpdir_mismatch' : 'extraction_failed' }) + '\n');
    process.exitCode = 1;
  }
}
