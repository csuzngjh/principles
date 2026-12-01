#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const USAGE = `usage: node historical-lineage-audit.mjs --snapshot <dir> --out <dir> [--inventory <file>] [--dataset <file>] [--admission-report <file>] [--allow-legacy-baseline state=003,trajectory=2]`;

function usageError(message) {
  console.error(JSON.stringify({ ok: false, reason: 'usage_error', detail: message, usage: USAGE }));
  process.exit(2);
}

function parseArgs(argv) {
  const args = { snapshot: null, out: null, inventory: null, dataset: null, admissionReport: null, allowLegacyBaseline: null };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!Object.hasOwn(args, key.replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase()))) usageError(`unknown flag ${key}`);
    const name = key.replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) usageError(`missing value for ${key}`);
    args[name] = value;
    i += 1;
  }
  if (!args.snapshot || !args.out) usageError('--snapshot and --out are required');
  return args;
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all().map((row) => row.name));
}

function count(db, table) {
  return tableExists(db, table) ? db.prepare(`SELECT COUNT(*) AS c FROM ${JSON.stringify(table)}`).get().c : null;
}

function maxVersion(versions) {
  return versions.length ? [...versions].sort().at(-1) : null;
}

function parseJsonObject(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function ms(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

function beforeCount(rows, sessionId, painTime) {
  const t = ms(painTime);
  return rows.filter((row) => row.session_id === sessionId && t !== null && ms(row.created_at) !== null && ms(row.created_at) <= t);
}

function statusCounts(items) {
  const counts = {};
  for (const item of items) counts[item.status] = (counts[item.status] ?? 0) + 1;
  return counts;
}

function hashGroup(kind, value) {
  return `${kind}-${createHash('sha256').update(String(value)).digest('hex').slice(0, 12)}`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const snapshotDir = path.resolve(args.snapshot);
  const outDir = path.resolve(args.out);
  const statePath = path.join(snapshotDir, 'state.db');
  const trajectoryPath = path.join(snapshotDir, 'trajectory.db');
  for (const file of [statePath, trajectoryPath]) {
    if (!existsSync(file)) {
      console.error(JSON.stringify({ ok: false, reason: 'snapshot_input_missing', detail: file }));
      process.exit(1);
    }
  }
  if (existsSync(outDir)) {
    console.error(JSON.stringify({ ok: false, reason: 'out_already_exists', detail: outDir }));
    process.exit(1);
  }

  const inputFiles = { stateDb: statePath, trajectoryDb: trajectoryPath };
  const inputHashes = { stateDbSha256: sha256File(statePath), trajectoryDbSha256: sha256File(trajectoryPath) };
  for (const [key, value] of [['inventory', args.inventory], ['dataset', args.dataset], ['admissionReport', args.admissionReport]]) {
    if (value) {
      inputFiles[key] = path.resolve(value);
      inputHashes[`${key}Sha256`] = sha256File(value);
    }
  }

  const state = new Database(statePath, { readonly: true, fileMustExist: true });
  const traj = new Database(trajectoryPath, { readonly: true, fileMustExist: true });
  try {
    const stateVersionRows = tableExists(state, 'schema_version') ? state.prepare('SELECT version FROM schema_version').all().map((r) => String(r.version)) : [];
    const stateVersion = maxVersion(stateVersionRows);
    const trajectoryVersion = tableExists(traj, 'schema_version') ? traj.prepare('SELECT version FROM schema_version LIMIT 1').get()?.version ?? null : null;
    const strictOk = stateVersion === '004' && Number(trajectoryVersion) === 3;
    const legacyOk = stateVersion === '003' && Number(trajectoryVersion) === 2;
    const legacyRequested = args.allowLegacyBaseline === 'state=003,trajectory=2';
    if (!strictOk && !(legacyOk && legacyRequested)) {
      console.error(JSON.stringify({
        ok: false,
        reason: 'schema_baseline_incompatible',
        stateVersion,
        trajectoryVersion,
        required: { state: '004', trajectory: 3 },
        legacyOverride: 'use --allow-legacy-baseline state=003,trajectory=2 only for a frozen forensic snapshot',
      }));
      process.exit(1);
    }

    const snapshotReportPath = path.join(snapshotDir, 'snapshot-report.json');
    const snapshotReport = existsSync(snapshotReportPath) ? readJson(snapshotReportPath) : null;
    const snapshotTakenAt = snapshotReport?.takenAt ?? snapshotReport?.capturedAt ?? snapshotReport?.finishedAt ?? null;
    const blobManifestPath = path.join(snapshotDir, 'blob-manifest.json');
    const blobManifest = existsSync(blobManifestPath) ? readJson(blobManifestPath) : null;

    const painCols = columns(traj, 'pain_events');
    const toolCols = columns(traj, 'tool_calls');
    const envTable = tableExists(traj, 'environment_snapshots');
    const painRows = traj.prepare(`
      SELECT id, session_id, source, score, severity, origin, confidence,
             length(text) AS textLength, canonical_pain_id, runtime_task_id, host_kind, created_at
      FROM pain_events ORDER BY created_at, id
    `).all();
    const sessions = new Map(traj.prepare('SELECT session_id, started_at, updated_at FROM sessions').all().map((r) => [r.session_id, r]));
    const users = traj.prepare(`SELECT id, session_id, turn_index, created_at, raw_text IS NOT NULL AS hasRaw, blob_ref FROM user_turns`).all();
    const assistants = traj.prepare(`SELECT id, session_id, run_id, created_at, raw_text IS NOT NULL AS hasRaw, blob_ref FROM assistant_turns`).all();
    const tools = traj.prepare(`SELECT id, session_id, created_at, host_kind, tool_name, outcome,
      json_valid(params_json) AS paramsJsonValid, length(result_preview) AS resultPreviewLength,
      substr(result_preview, -3) AS resultPreviewTail ${toolCols.has('turn_id') ? ', turn_id' : ', NULL AS turn_id'}
      FROM tool_calls`).all();
    const envRows = envTable ? traj.prepare('SELECT id, session_id, capture_kind, host_kind, captured_at, payload_sha256 FROM environment_snapshots').all() : [];

    const taskRows = tableExists(state, 'tasks') ? state.prepare('SELECT task_id, task_kind, status, created_at, updated_at, diagnostic_json FROM tasks').all().map((row) => ({ ...row, diagnostic: parseJsonObject(row.diagnostic_json) })) : [];
    const runRows = tableExists(state, 'runs') ? state.prepare('SELECT run_id, task_id, execution_status, started_at, ended_at FROM runs').all() : [];
    const artifactRows = tableExists(state, 'artifacts') ? state.prepare('SELECT artifact_id, task_id, run_id, artifact_kind, created_at FROM artifacts').all() : [];
    const painDiagnosisRows = tableExists(state, 'pain_diagnoses') ? state.prepare('SELECT id, pain_id, task_id, created_at FROM pain_diagnoses').all() : [];
    const piRows = tableExists(state, 'pi_artifacts') ? state.prepare('SELECT artifact_id AS piArtifactId, artifact_kind AS kind, source_task_id, validation_status, created_at FROM pi_artifacts').all() : [];
    const candidateRows = tableExists(state, 'principle_candidates') ? state.prepare('SELECT candidate_id, task_id, status, created_at FROM principle_candidates').all() : [];

    const painByCanonical = new Map();
    const duplicateCanonical = new Set();
    for (const pain of painRows) {
      const key = pain.canonical_pain_id ?? null;
      if (!key) continue;
      if (painByCanonical.has(key)) duplicateCanonical.add(key);
      painByCanonical.set(key, pain);
    }
    const tasksById = new Map(taskRows.map((task) => [task.task_id, task]));
    const diagnosticsByPain = new Map();
    for (const task of taskRows.filter((t) => t.task_kind === 'diagnostician')) {
      const sourcePain = typeof task.diagnostic?.sourcePainId === 'string' ? task.diagnostic.sourcePainId : null;
      if (!sourcePain) continue;
      if (!diagnosticsByPain.has(sourcePain)) diagnosticsByPain.set(sourcePain, []);
      diagnosticsByPain.get(sourcePain).push(task);
    }

    const dataset = args.dataset ? readJson(args.dataset) : null;
    const frozenByOriginalPain = new Map((dataset?.samples ?? []).map((sample) => [sample.originalPainId, sample]));
    const admission = args.admissionReport ? readJson(args.admissionReport) : null;
    const admissionByCase = new Map((admission?.perSample ?? []).map((sample) => [sample.caseId, sample]));

    const painLinkageItems = [];
    const perPain = painRows.map((pain) => {
      const canonical = pain.canonical_pain_id ?? null;
      const taskId = pain.runtime_task_id ?? null;
      const directTask = taskId ? tasksById.get(taskId) ?? null : null;
      const reverseTasks = canonical ? diagnosticsByPain.get(canonical) ?? [] : [];
      let diagnosisStatus;
      if (!taskId) {
        const ageMs = snapshotTakenAt && ms(snapshotTakenAt) !== null && ms(pain.created_at) !== null ? ms(snapshotTakenAt) - ms(pain.created_at) : null;
        diagnosisStatus = ageMs !== null && ageMs >= 0 && ageMs <= 60_000 ? 'skew_window_candidate' : 'missing_runtime_task_id';
      } else if (!directTask) diagnosisStatus = 'missing_task_row';
      else if (reverseTasks.length > 1) diagnosisStatus = 'ambiguous_multiple_tasks';
      else if (reverseTasks.length === 1 && reverseTasks[0].task_id === taskId) diagnosisStatus = 'matched';
      else diagnosisStatus = 'lineage_mismatch';
      painLinkageItems.push({ canonicalPainId: canonical, runtimeTaskId: taskId, status: diagnosisStatus });

      const uBefore = beforeCount(users, pain.session_id, pain.created_at);
      const aBefore = beforeCount(assistants, pain.session_id, pain.created_at);
      const tBefore = beforeCount(tools, pain.session_id, pain.created_at);
      const envBefore = envRows.filter((row) => row.session_id === pain.session_id && ms(row.captured_at) !== null && ms(pain.created_at) !== null && ms(row.captured_at) <= ms(pain.created_at));
      const sessionExists = sessions.has(pain.session_id);
      const anyTrajectory = sessionExists && (uBefore.length + aBefore.length + tBefore.length) > 0;
      const conversation = uBefore.length > 0 && aBefore.length > 0;
      const completeUser = uBefore.some((row) => row.hasRaw || row.blob_ref);
      const completeAssistant = aBefore.some((row) => row.hasRaw || row.blob_ref);
      let pipelineStatus;
      if (!pain.host_kind || !sessionExists || !conversation) pipelineStatus = 'not_recoverable_host_or_trajectory_unavailable';
      else if (!completeUser || !completeAssistant) pipelineStatus = 'supplementable_source_content_incomplete';
      else pipelineStatus = 'lineage_candidate';

      const frozen = canonical ? frozenByOriginalPain.get(canonical) ?? null : null;
      const admissionSample = frozen ? admissionByCase.get(frozen.experimentPainId) ?? null : null;
      const diagnosisRecord = canonical ? painDiagnosisRows.filter((row) => row.pain_id === canonical) : [];
      const downstreamTasks = canonical ? taskRows.filter((task) => task.diagnostic?.sourcePainId === canonical) : [];
      const taskIds = new Set(downstreamTasks.map((task) => task.task_id));
      const runs = runRows.filter((run) => taskIds.has(run.task_id));
      const artifacts = artifactRows.filter((artifact) => taskIds.has(artifact.task_id));
      const piArtifacts = piRows.filter((artifact) => taskIds.has(artifact.source_task_id));
      const candidates = candidateRows.filter((candidate) => taskIds.has(candidate.task_id));

      return {
        painEventId: pain.id,
        canonicalPainId: canonical,
        canonicalIdUnique: canonical ? !duplicateCanonical.has(canonical) : false,
        sessionId: pain.session_id,
        source: pain.source,
        severity: pain.severity,
        origin: pain.origin,
        hostKind: pain.host_kind || null,
        createdAt: pain.created_at,
        textLength: pain.textLength ?? 0,
        frozenSampleId: frozen?.experimentPainId ?? null,
        linkage: {
          sessionExists,
          trajectoryRowsBeforePain: { userTurns: uBefore.length, assistantTurns: aBefore.length, toolCalls: tBefore.length },
          sourceContentAnchors: { completeUserTurnPresent: completeUser, completeAssistantTurnPresent: completeAssistant },
          environmentSnapshotsBeforePain: envBefore.length,
        },
        diagnosisLinkage: {
          status: diagnosisStatus,
          runtimeTaskId: taskId,
          directTaskExists: Boolean(directTask),
          reverseMatchedTaskIds: reverseTasks.map((task) => task.task_id),
          directTaskCreatedAt: directTask?.created_at ?? null,
          writeLatencyMs: directTask && ms(directTask.created_at) !== null && ms(pain.created_at) !== null ? ms(directTask.created_at) - ms(pain.created_at) : null,
          painDiagnosisRows: diagnosisRecord.length,
        },
        stateChain: {
          taskCountByKind: Object.fromEntries([...downstreamTasks.reduce((acc, task) => acc.set(task.task_kind, (acc.get(task.task_kind) ?? 0) + 1), new Map())].sort()),
          runCount: runs.length,
          artifactCount: artifacts.length,
          piArtifactCount: piArtifacts.length,
          principleCandidateCount: candidates.length,
        },
        researchPaths: {
          pipelineReplay: {
            status: admissionSample ? (admissionSample.pathReadiness?.PIPELINE_REPLAY === 'READY' ? 'probe_ready' : 'probe_blocked') : pipelineStatus,
            blockers: admissionSample?.pathBlockers?.PIPELINE_REPLAY ?? [],
          },
          expectationLabeling: {
            status: admissionSample ? (admissionSample.pathReadiness?.EXPECTATION_LABELING === 'READY' ? 'probe_ready' : 'probe_blocked') : (pipelineStatus === 'lineage_candidate' ? 'supplementable_needs_owner_expectation' : 'not_recoverable_host_or_trajectory_unavailable'),
            blockers: admissionSample?.pathBlockers?.EXPECTATION_LABELING ?? [],
          },
          behaviorBranch: {
            status: admissionSample ? (admissionSample.pathReadiness?.BEHAVIOR_BRANCH === 'READY' ? 'probe_ready' : 'probe_blocked') : (envBefore.length > 0 ? 'lineage_candidate' : 'unrecoverable_environment_unavailable'),
            blockers: admissionSample?.pathBlockers?.BEHAVIOR_BRANCH ?? [],
          },
        },
      };
    });

    const diagnosisToPain = taskRows.filter((task) => task.task_kind === 'diagnostician').map((task) => {
      const sourcePain = typeof task.diagnostic?.sourcePainId === 'string' ? task.diagnostic.sourcePainId : null;
      let status = 'missing_source_pain_id';
      if (sourcePain && painByCanonical.has(sourcePain)) status = duplicateCanonical.has(sourcePain) ? 'ambiguous_duplicate_pain_anchor' : 'matched';
      else if (sourcePain) status = 'missing_pain_anchor';
      return { taskId: task.task_id, sourcePainId: sourcePain, status };
    });
    const painDiagnosisToPain = painDiagnosisRows.map((row) => ({
      id: row.id,
      painId: row.pain_id,
      taskId: row.task_id,
      status: painByCanonical.has(row.pain_id) ? (tasksById.has(row.task_id) ? 'matched' : 'missing_task_anchor') : 'missing_pain_anchor',
    }));

    const assistantRuns = new Map();
    for (const row of assistants) {
      const key = `${row.session_id}\0${row.run_id}`;
      assistantRuns.set(key, (assistantRuns.get(key) ?? 0) + 1);
    }
    const toolItems = tools.map((tool) => {
      let status;
      if (!toolCols.has('turn_id')) status = 'unavailable_schema_no_turn_id';
      else if (!tool.turn_id) status = 'missing_turn_id';
      else {
        const n = assistantRuns.get(`${tool.session_id}\0${tool.turn_id}`) ?? 0;
        status = n === 1 ? 'matched' : n > 1 ? 'ambiguous_turn_anchor' : 'missing_turn_anchor';
      }
      return { id: tool.id, sessionId: tool.session_id, status };
    });

    const groupMap = new Map();
    for (const pain of painRows) {
      const key = pain.session_id || '(missing-session)';
      if (!groupMap.has(key)) groupMap.set(key, []);
      groupMap.get(key).push(pain);
    }
    const sourceGroups = [...groupMap.entries()].map(([sessionId, rows]) => ({
      sourceGroupId: hashGroup('sg', `session:${sessionId}`),
      rule: 'mechanical:all-pain-rows-in-one-trajectory-session',
      sessionId,
      painCount: rows.length,
      frozenPainCount: rows.filter((row) => row.canonical_pain_id && frozenByOriginalPain.has(row.canonical_pain_id)).length,
      distinctHosts: [...new Set(rows.map((row) => row.host_kind || 'unknown'))].sort(),
    }));

    const blobRefs = [...users, ...assistants].map((row) => row.blob_ref).filter(Boolean);
    const manifestRefs = new Set((blobManifest?.blobs ?? blobManifest?.files ?? []).map((row) => typeof row === 'string' ? row : row.ref ?? row.name).filter(Boolean));
    const blobStatusCounts = {};
    for (const ref of blobRefs) {
      const status = blobManifest ? (manifestRefs.has(ref) ? 'manifest_matched' : 'manifest_missing') : 'unverified_no_blob_manifest';
      blobStatusCounts[status] = (blobStatusCounts[status] ?? 0) + 1;
    }

    const pipelineCandidates = perPain.filter((row) => ['lineage_candidate', 'probe_ready'].includes(row.researchPaths.pipelineReplay.status));
    const frozenRows = perPain.filter((row) => row.frozenSampleId);
    const frozenIds = new Set(frozenRows.map((row) => row.canonicalPainId));
    const frozenSessions = new Set(frozenRows.map((row) => row.sessionId));
    const newPipelineCandidates = pipelineCandidates.filter((row) => !frozenIds.has(row.canonicalPainId));
    const candidateSessions = new Set(pipelineCandidates.map((row) => row.sessionId));
    const newCandidateSessions = new Set(newPipelineCandidates.map((row) => row.sessionId));
    const novelCandidateSessions = [...newCandidateSessions].filter((session) => !frozenSessions.has(session));
    const expectationReady = perPain.filter((row) => row.researchPaths.expectationLabeling.status === 'probe_ready');
    const expectationSupplementable = perPain.filter((row) => row.researchPaths.expectationLabeling.status === 'supplementable_needs_owner_expectation');
    const unrecoverable = perPain.filter((row) => row.researchPaths.pipelineReplay.status.startsWith('not_recoverable'));

    const distinctHosts = [...new Set(painRows.map((row) => row.host_kind).filter(Boolean))].sort();
    const strictComponents = {
      painAnchor: perPain.filter((p) => p.canonicalPainId && p.canonicalIdUnique).length,
      hostAttribution: perPain.filter((p) => p.hostKind).length,
      sessionLinked: perPain.filter((p) => p.linkage.sessionExists).length,
      conversationEvidence: perPain.filter((p) => p.linkage.trajectoryRowsBeforePain.userTurns > 0 && p.linkage.trajectoryRowsBeforePain.assistantTurns > 0).length,
      actionEvidence: perPain.filter((p) => p.linkage.trajectoryRowsBeforePain.toolCalls > 0).length,
      environmentSnapshot: perPain.filter((p) => p.linkage.environmentSnapshotsBeforePain > 0).length,
      expectationReady: expectationReady.length,
    };
    const strictComplete = perPain.filter((p) => p.canonicalPainId && p.canonicalIdUnique && p.hostKind && p.linkage.sessionExists && p.linkage.trajectoryRowsBeforePain.userTurns > 0 && p.linkage.trajectoryRowsBeforePain.assistantTurns > 0 && p.linkage.trajectoryRowsBeforePain.toolCalls > 0 && p.linkage.environmentSnapshotsBeforePain > 0 && p.researchPaths.expectationLabeling.status === 'probe_ready').length;

    const report = {
      schema: 'pd-historical-lineage-audit.v1',
      generatedAt: new Date().toISOString(),
      readOnly: true,
      inputs: { files: inputFiles, sha256: inputHashes },
      baseline: {
        mode: strictOk ? 'current-clean-slate' : 'legacy-forensic',
        state: { found: stateVersion, required: '004', versionsPresent: stateVersionRows },
        trajectory: { found: trajectoryVersion, required: 3 },
        warning: strictOk ? null : 'Frozen historical snapshot is below clean-slate baseline; results are forensic lineage evidence, not proof of current writer correctness.',
      },
      snapshotConsistency: {
        evidenceFile: snapshotReport ? 'snapshot-report.json' : null,
        takenAt: snapshotTakenAt,
        status: snapshotReport?.ok === true ? 'consistent_within_capture_window' : 'unproven',
        note: 'Cross-database capture consistency is separate from cross-database write latency; absence beyond the uncalibrated PRI-1290 windows is classified as skew_window_candidate when temporally plausible, never proven loss.',
      },
      tableCounts: {
        state: Object.fromEntries(['tasks', 'runs', 'artifacts', 'pain_diagnoses', 'pi_artifacts', 'principle_candidates'].map((name) => [name, count(state, name)])),
        trajectory: Object.fromEntries(['sessions', 'pain_events', 'user_turns', 'assistant_turns', 'tool_calls', 'environment_snapshots'].map((name) => [name, count(traj, name)])),
      },
      integrity: {
        stateIntegrityCheck: state.pragma('integrity_check', { simple: true }),
        trajectoryIntegrityCheck: traj.pragma('integrity_check', { simple: true }),
      },
      inventory: {
        painEvents: { total: painRows.length, uniqueCanonicalIds: new Set(painRows.map((row) => row.canonical_pain_id).filter(Boolean)).size, nullCanonicalIds: painRows.filter((row) => !row.canonical_pain_id).length, duplicateCanonicalIds: duplicateCanonical.size },
      },
      independence: {
        sessions: { count: new Set(painRows.map((row) => row.session_id)).size, denominator: painRows.length },
        sourceGroups: { count: sourceGroups.length, denominator: painRows.length, rule: 'mechanical:all-pain-rows-in-one-trajectory-session' },
        confirmedHosts: { count: distinctHosts.length, values: distinctHosts, unknownHostPainCount: painRows.filter((row) => !row.host_kind).length, denominator: painRows.length },
      },
      trajectoryCoverage: {
        withAnyExecutionTrajectory: { count: perPain.filter((p) => p.linkage.sessionExists && (p.linkage.trajectoryRowsBeforePain.userTurns + p.linkage.trajectoryRowsBeforePain.assistantTurns + p.linkage.trajectoryRowsBeforePain.toolCalls) > 0).length, denominator: painRows.length },
        withConversationEvidence: { count: perPain.filter((p) => p.linkage.trajectoryRowsBeforePain.userTurns > 0 && p.linkage.trajectoryRowsBeforePain.assistantTurns > 0).length, denominator: painRows.length },
        withConversationAndActionEvidence: { count: perPain.filter((p) => p.linkage.trajectoryRowsBeforePain.userTurns > 0 && p.linkage.trajectoryRowsBeforePain.assistantTurns > 0 && p.linkage.trajectoryRowsBeforePain.toolCalls > 0).length, denominator: painRows.length },
      },
      diagnosisLinkage: {
        painToDiagnosis: { total: painRows.length, statusCounts: statusCounts(painLinkageItems), items: painLinkageItems },
        diagnosisToPain: { total: diagnosisToPain.length, statusCounts: statusCounts(diagnosisToPain), items: diagnosisToPain },
        painDiagnosisToPain: { total: painDiagnosisToPain.length, statusCounts: statusCounts(painDiagnosisToPain), items: painDiagnosisToPain },
      },
      toolAttribution: { total: tools.length, statusCounts: statusCounts(toolItems), note: toolCols.has('turn_id') ? 'turn_id is compared to assistant_turns.run_id only; host capability is not inferred.' : 'schema has no tool_calls.turn_id column; exact turn association is unavailable for every row.' },
      blobCoverage: { referencedRows: blobRefs.length, manifestPresent: Boolean(blobManifest), statusCounts: blobStatusCounts, rawAnchors: { userTurnsWithRawOrBlob: users.filter((row) => row.hasRaw || row.blob_ref).length, assistantTurnsWithRawOrBlob: assistants.filter((row) => row.hasRaw || row.blob_ref).length } },
      strictCompleteEventComponents: { counts: strictComponents, denominator: painRows.length, strictCompleteEvents: strictComplete },
      researchSummary: {
        pipelineReplayCandidates: { total: pipelineCandidates.length, frozen: pipelineCandidates.filter((row) => frozenIds.has(row.canonicalPainId)).length, beyondFrozen16: newPipelineCandidates.length, denominator: painRows.length },
        candidateIndependence: {
          allCandidatePains: pipelineCandidates.length,
          allCandidateSourceGroups: candidateSessions.size,
          frozenPains: frozenRows.length,
          frozenSourceGroups: frozenSessions.size,
          beyondFrozenPains: newPipelineCandidates.length,
          beyondFrozenSourceGroups: newCandidateSessions.size,
          novelBeyondFrozenSourceGroups: novelCandidateSessions.length,
          unionFrozenPlusNovelSourceGroups: frozenSessions.size + novelCandidateSessions.length,
          denominator: painRows.length,
        },
        expectationLabeling: { probeReady: expectationReady.length, supplementableNeedsOwnerExpectation: expectationSupplementable.length, denominator: painRows.length },
        behaviorBranchCandidates: { total: perPain.filter((row) => row.researchPaths.behaviorBranch.status !== 'unrecoverable_environment_unavailable' && row.researchPaths.behaviorBranch.status !== 'probe_blocked').length, denominator: painRows.length },
        unrecoverableForPipelineReplay: { total: unrecoverable.length, denominator: painRows.length },
      },
      sourceGroups,
      perPain,
    };

    mkdirSync(path.dirname(outDir), { recursive: true });
    mkdirSync(outDir, { recursive: false });
    writeFileSync(path.join(outDir, 'historical-lineage-audit.json'), `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ ok: true, out: outDir, painEvents: painRows.length, schema: report.schema })}\n`);
  } finally {
    state.close();
    traj.close();
  }
}

main();
