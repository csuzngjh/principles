import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(TEST_DIR, '../dev/pd-lab/historical-lineage-audit.mjs');

type SnapshotOptions = {
  stateVersion?: string;
  trajectoryVersion?: number;
  formal?: boolean;
  fidelityMode?: 'FULL_FIDELITY' | 'DB_ONLY';
  consistencyStatus?: string;
  takenAt?: string;
  blobDigest?: 'valid' | 'mismatch' | 'missing-file';
  malformedManifest?: boolean;
  omitEnvironment?: boolean;
};

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function createStateDb(file: string, version: string) {
  const db = new Database(file);
  db.exec(`
    CREATE TABLE schema_version(version TEXT NOT NULL);
    CREATE TABLE tasks(
      task_id TEXT PRIMARY KEY, task_kind TEXT NOT NULL, status TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, lease_owner TEXT, lease_expires_at TEXT,
      attempt_count INTEGER NOT NULL, max_attempts INTEGER NOT NULL, last_error TEXT,
      input_ref TEXT, result_ref TEXT, diagnostic_json TEXT, lease_generation INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE runs(
      run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, runtime_kind TEXT, execution_status TEXT NOT NULL,
      started_at TEXT NOT NULL, ended_at TEXT, reason TEXT, output_ref TEXT, input_payload TEXT, output_payload TEXT,
      error_category TEXT, attempt_number INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE artifacts(artifact_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL, artifact_kind TEXT NOT NULL, content_json TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE pain_diagnoses(
      id TEXT PRIMARY KEY, pain_id TEXT NOT NULL, task_id TEXT NOT NULL, diagnosis_id TEXT NOT NULL,
      category TEXT NOT NULL, root_cause TEXT NOT NULL, evidence_json TEXT, confidence REAL,
      artifact_id TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE pi_artifacts(artifact_id TEXT PRIMARY KEY, artifact_kind TEXT NOT NULL, source_task_id TEXT, source_principle_id TEXT, source_rule_id TEXT, lineage_artifact_ids TEXT, validation_status TEXT, content_json TEXT, created_at TEXT NOT NULL, updated_at TEXT, revision_epoch INTEGER);
    CREATE TABLE principle_candidates(candidate_id TEXT PRIMARY KEY, artifact_id TEXT, task_id TEXT, source_run_id TEXT, title TEXT, description TEXT, confidence REAL, source_recommendation_json TEXT, idempotency_key TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, consumed_at TEXT, recommendation_kind TEXT, trigger_pattern TEXT, action TEXT, abstracted_principle TEXT, admission_json TEXT);
    CREATE TABLE dead_letter_pains(id TEXT PRIMARY KEY, pain_id TEXT NOT NULL, pain_data TEXT NOT NULL, failed_at TEXT NOT NULL, retry_count INTEGER NOT NULL, retried_at TEXT);
    CREATE TABLE pending_agent_drafts(id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
    CREATE TABLE intent_decisions(id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
  `);
  for (const v of ['000', '001', '002', version].filter((v, i, a) => a.indexOf(v) === i)) {
    if (version === '003' || v === version) db.prepare('INSERT INTO schema_version(version) VALUES (?)').run(v);
  }
  if (version === '004') {
    db.prepare('DELETE FROM schema_version').run();
    for (const v of ['000', '001', '002', '003', '004']) db.prepare('INSERT INTO schema_version(version) VALUES (?)').run(v);
  }
  const insertTask = db.prepare('INSERT INTO tasks(task_id,task_kind,status,created_at,updated_at,lease_owner,lease_expires_at,attempt_count,max_attempts,last_error,input_ref,result_ref,diagnostic_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
  insertTask.run('diagnosis_cp1', 'diagnostician', 'succeeded', '2026-11-01T09:59:59.500Z', '2026-11-01T10:00:03.000Z', null, null, 1, 3, null, 'cp1', null, JSON.stringify({ sourcePainId: 'cp1', reasonSummary: 'redacted', source: 'automatic_detector', severity: 'severe', sessionIdHint: 's-real', evidence: [] }));
  insertTask.run('diagnosis_orphan', 'diagnostician', 'succeeded', '2026-11-01T10:01:00.000Z', '2026-11-01T10:01:03.000Z', null, null, 1, 3, null, 'cp-missing', null, JSON.stringify({ sourcePainId: 'cp-missing', evidence: [] }));
  db.prepare('INSERT INTO runs(run_id,task_id,runtime_kind,execution_status,started_at,ended_at,reason,output_ref,input_payload,output_payload,error_category,attempt_number,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('run-diagnosis-cp1', 'diagnosis_cp1', 'internal', 'succeeded', '2026-11-01T10:00:00.000Z', '2026-11-01T10:00:03.000Z', null, null, '{}', '{}', null, 1, '2026-11-01T10:00:00.000Z', '2026-11-01T10:00:03.000Z');
  db.prepare('INSERT INTO artifacts VALUES (?,?,?,?,?,?)')
    .run('artifact-diagnosis-cp1', 'run-diagnosis-cp1', 'diagnosis_cp1', 'diagnostician_output', '{"redacted":true}', '2026-11-01T10:00:03.000Z');
  db.prepare('INSERT INTO pain_diagnoses VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('diagnosis_cp1::diag-out-1', 'cp1', 'diagnosis_cp1', 'diag-out-1', 'Design', 'redacted root cause', JSON.stringify([{ sourceRef: 'pain:1', note: 'redacted' }]), 0.8, 'artifact-diagnosis-cp1', '2026-11-01T10:00:03.100Z');
  db.prepare('INSERT INTO pi_artifacts(artifact_id,artifact_kind,source_task_id,source_principle_id,source_rule_id,lineage_artifact_ids,validation_status,content_json,created_at,updated_at,revision_epoch) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run('pi-art-1', 'dreamer_output', 'diagnosis_cp1', null, null, '[]', 'valid', '{}', '2026-11-01T10:00:04.000Z', '2026-11-01T10:00:04.000Z', 1);
  db.prepare('INSERT INTO principle_candidates(candidate_id,artifact_id,task_id,source_run_id,title,description,confidence,source_recommendation_json,idempotency_key,status,created_at,consumed_at,recommendation_kind,trigger_pattern,action,abstracted_principle,admission_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('candidate-1', 'artifact-diagnosis-cp1', 'diagnosis_cp1', 'run-diagnosis-cp1', 'redacted', 'redacted', 0.8, '{}', 'idem-1', 'consumed', '2026-11-01T10:00:03.200Z', null, 'principle', null, null, 'redacted', '{}');
  db.close();
}

function createTrajectoryDb(file: string, version: number, opts: SnapshotOptions) {
  const db = new Database(file);
  const turnIdColumn = version >= 3 ? ', turn_id TEXT' : '';
  db.exec(`
    CREATE TABLE schema_version(version INTEGER NOT NULL);
    INSERT INTO schema_version(version) VALUES (${version});
    CREATE TABLE sessions(session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE pain_events(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL NOT NULL, reason TEXT NOT NULL, severity TEXT NOT NULL, origin TEXT, confidence REAL, text TEXT, canonical_pain_id TEXT, runtime_task_id TEXT, host_kind TEXT, created_at TEXT NOT NULL);
    CREATE UNIQUE INDEX idx_pain_events_canonical_pain_id ON pain_events(canonical_pain_id) WHERE canonical_pain_id IS NOT NULL;
    CREATE TABLE user_turns(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, raw_text TEXT, blob_ref TEXT, raw_excerpt TEXT, correction_detected INTEGER, correction_cue TEXT, references_assistant_turn_id INTEGER, created_at TEXT NOT NULL);
    CREATE TABLE assistant_turns(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT NOT NULL, provider TEXT, model TEXT, raw_text TEXT, sanitized_text TEXT, usage_json TEXT, empathy_signal_json TEXT, blob_ref TEXT, raw_excerpt TEXT, stop_reason TEXT, thinking_blocks_count INTEGER, created_at TEXT NOT NULL);
    CREATE TABLE tool_calls(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER, exit_code INTEGER, error_type TEXT, error_message TEXT, params_json TEXT, result_preview TEXT, created_at TEXT NOT NULL, tool_use_id TEXT, project_dir TEXT, host_kind TEXT${turnIdColumn});
  `);
  if (version >= 3) {
    db.exec(`CREATE TABLE environment_snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, capture_kind TEXT NOT NULL, host_kind TEXT, host_version TEXT, runtime_version TEXT, agent_config_digest TEXT, model_config_digest TEXT, repo_commit TEXT, workspace_state_digest TEXT, feature_flags_digest TEXT, capture_schema_version TEXT NOT NULL, captured_at TEXT NOT NULL, payload_json TEXT NOT NULL, payload_sha256 TEXT NOT NULL)`);
  }
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('s-real', '2026-11-01T09:50:00.000Z', '2026-11-01T10:05:00.000Z');
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('cli', '2026-11-01T09:00:00.000Z', '2026-11-01T10:05:00.000Z');
  db.prepare('INSERT INTO pain_events(session_id,source,score,reason,severity,origin,confidence,text,canonical_pain_id,runtime_task_id,host_kind,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('s-real', 'automatic_detector', 80, 'redacted pain', 'severe', 'system_infer', 0.9, 'SECRET-PAIN-BODY', 'cp1', 'diagnosis_cp1', 'openclaw', '2026-11-01T10:00:00.000Z');
  db.prepare('INSERT INTO pain_events(session_id,source,score,reason,severity,origin,confidence,text,canonical_pain_id,runtime_task_id,host_kind,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('cli', 'manual', 50, 'redacted pain', 'moderate', 'user_explicit', 1, 'SECRET-PAIN-BODY-2', 'cp2', null, null, '2026-11-01T10:02:00.000Z');
  db.prepare('INSERT INTO user_turns(session_id,turn_index,raw_text,blob_ref,raw_excerpt,correction_detected,correction_cue,references_assistant_turn_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('s-real', 1, null, 'blob-user-1', 'excerpt', 0, null, null, '2026-11-01T09:59:00.000Z');
  db.prepare('INSERT INTO assistant_turns(session_id,run_id,provider,model,raw_text,sanitized_text,usage_json,empathy_signal_json,blob_ref,raw_excerpt,stop_reason,thinking_blocks_count,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('s-real', 'host-turn-1', 'test-provider', 'test-model', 'SECRET-ASSISTANT-BODY', 'redacted', '{}', '{}', null, 'excerpt', 'stop', 0, '2026-11-01T09:59:30.000Z');
  if (version >= 3) {
    db.prepare('INSERT INTO tool_calls(session_id,tool_name,outcome,duration_ms,exit_code,error_type,error_message,params_json,result_preview,created_at,tool_use_id,project_dir,host_kind,turn_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('s-real', 'exec', 'failure', 5, 1, 'TestError', null, JSON.stringify({ secret: 'SECRET-PARAMS' }), 'SECRET-RESULT...', '2026-11-01T09:59:40.000Z', 'tool-use-1', '/tmp/project', 'openclaw', 'host-turn-1');
    if (!opts.omitEnvironment) {
      const payload = JSON.stringify({ hostKind: 'openclaw', hostVersion: 'host-test', runtimeVersion: 'runtime-test', agentConfigDigest: 'a'.repeat(64), modelConfigDigest: 'b'.repeat(64), repoCommit: 'commit', workspaceStateDigest: 'c'.repeat(64), featureFlagsDigest: 'd'.repeat(64) });
      db.prepare('INSERT INTO environment_snapshots(session_id,capture_kind,host_kind,host_version,runtime_version,agent_config_digest,model_config_digest,repo_commit,workspace_state_digest,feature_flags_digest,capture_schema_version,captured_at,payload_json,payload_sha256) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run('s-real', 'session_start', 'openclaw', 'host-test', 'runtime-test', 'a'.repeat(64), 'b'.repeat(64), 'commit', 'c'.repeat(64), 'd'.repeat(64), 'pd-environment-snapshot.v1', '2026-11-01T09:59:50.000Z', payload, sha256(payload));
    }
  } else {
    db.prepare('INSERT INTO tool_calls(session_id,tool_name,outcome,duration_ms,exit_code,error_type,error_message,params_json,result_preview,created_at,tool_use_id,project_dir,host_kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('s-real', 'exec', 'failure', 5, 1, 'TestError', null, JSON.stringify({ secret: 'SECRET-PARAMS' }), 'SECRET-RESULT...', '2026-11-01T09:59:40.000Z', 'tool-use-1', '/tmp/project', 'openclaw');
  }
  db.prepare('INSERT INTO user_turns(session_id,turn_index,raw_text,blob_ref,raw_excerpt,correction_detected,correction_cue,references_assistant_turn_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('cli', 1, 'SECRET-CLI-USER', null, 'excerpt', 0, null, null, '2026-11-01T10:01:00.000Z');
  db.close();
}

function writeFormalManifests(root: string, snapshot: string, opts: SnapshotOptions) {
  const fidelityMode = opts.fidelityMode ?? 'FULL_FIDELITY';
  const consistencyStatus = opts.consistencyStatus ?? 'CONSISTENT_WITHIN_WINDOW';
  let blobManifestSha: string | null = null;
  if (fidelityMode === 'FULL_FIDELITY') {
    mkdirSync(path.join(snapshot, 'blobs'), { recursive: true });
    const goodBytes = Buffer.from('SECRET-USER-LONG-BODY');
    const bytes = opts.blobDigest === 'mismatch' ? Buffer.from('tampered blob bytes') : goodBytes;
    if (opts.blobDigest !== 'missing-file') writeFileSync(path.join(snapshot, 'blobs', 'blob-user-1'), bytes);
    const blobManifest = {
      schema: 'pd-lab-blob-manifest.v1',
      ok: true,
      consistencyStatus: 'CONSISTENT_WITHIN_WINDOW',
      files: [{ path: 'blobs/blob-user-1', ref: 'blob-user-1', bytes: goodBytes.length, sha256: sha256(goodBytes), referenceCount: 1, referencedBy: ['user_turns:1'] }],
    };
    writeFileSync(path.join(snapshot, 'blob-manifest.json'), JSON.stringify(blobManifest));
    blobManifestSha = sha256(readFileSync(path.join(snapshot, 'blob-manifest.json')));
  }
  const manifest: any = {
    schema: 'pd-lab-snapshot.v1',
    snapshotId: 'fixture-snapshot',
    fidelityMode,
    capturedAt: opts.takenAt ?? '2026-11-01T11:00:00.000Z',
    consistencyStatus,
    components: {
      stateDb: { status: 'CAPTURED', path: 'state.db', sha256: sha256(readFileSync(path.join(snapshot, 'state.db'))) },
      trajectoryDb: { status: 'CAPTURED', path: 'trajectory.db', sha256: sha256(readFileSync(path.join(snapshot, 'trajectory.db'))), wal: 'ABSENT' },
      blobStore: fidelityMode === 'FULL_FIDELITY'
        ? { status: 'CAPTURED', manifestPath: 'blob-manifest.json', manifestSchema: 'pd-lab-blob-manifest.v1', manifestSha256: blobManifestSha }
        : { status: 'NOT_CAPTURED', reason: 'fixture DB_ONLY', affectedResearchPaths: ['PIPELINE_REPLAY'] },
    },
    scope: { caseIds: null, blobSelection: 'REQUIRED_LINKED_TURNS_ONLY' },
    capture: { executor: 'fixture', toolVersion: 'test', decisionRefs: { d3: 'D3-test', d6: 'D6-test' } },
  };
  writeFileSync(path.join(snapshot, 'snapshot-manifest.json'), opts.malformedManifest ? '{"schema":"wrong"' : JSON.stringify(manifest));
  writeFileSync(path.join(root, 'snapshot-report.json'), JSON.stringify({
    takenAt: opts.takenAt ?? '2026-11-01T11:00:00.000Z',
    ok: consistencyStatus === 'CONSISTENT_WITHIN_WINDOW',
    consistency: { status: consistencyStatus },
    snapshots: {
      state: { sha256: sha256(readFileSync(path.join(snapshot, 'state.db'))) },
      trajectory: { sha256: sha256(readFileSync(path.join(snapshot, 'trajectory.db'))) },
    },
  }));
}

function rebindSnapshotDbDigests(root: string, snapshot: string) {
  const manifestPath = path.join(snapshot, 'snapshot-manifest.json');
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.components.stateDb.sha256 = sha256(readFileSync(path.join(snapshot, 'state.db')));
    manifest.components.trajectoryDb.sha256 = sha256(readFileSync(path.join(snapshot, 'trajectory.db')));
    writeFileSync(manifestPath, JSON.stringify(manifest));
  } catch { /* no formal snapshot manifest in this fixture */ }
  const reportPath = path.join(root, 'snapshot-report.json');
  try {
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    if (report.snapshots?.state) report.snapshots.state.sha256 = sha256(readFileSync(path.join(snapshot, 'state.db')));
    if (report.snapshots?.trajectory) report.snapshots.trajectory.sha256 = sha256(readFileSync(path.join(snapshot, 'trajectory.db')));
    writeFileSync(reportPath, JSON.stringify(report));
  } catch { /* no formal snapshot report in this fixture */ }
}

function makeSnapshot(root: string, opts: SnapshotOptions = {}) {
  const snapshot = path.join(root, 'snapshot');
  mkdirSync(snapshot, { recursive: true });
  const stateVersion = opts.stateVersion ?? '003';
  const trajectoryVersion = opts.trajectoryVersion ?? 2;
  createStateDb(path.join(snapshot, 'state.db'), stateVersion);
  createTrajectoryDb(path.join(snapshot, 'trajectory.db'), trajectoryVersion, opts);
  if (opts.formal) writeFormalManifests(root, snapshot, opts);
  else writeFileSync(path.join(root, 'snapshot-report.json'), JSON.stringify({ takenAt: opts.takenAt ?? '2026-11-01T11:00:00.000Z' }));
  return snapshot;
}

function writeDatasetAndAdmission(root: string) {
  const dataset = path.join(root, 'dataset.json');
  writeFileSync(dataset, JSON.stringify({
    spec: 'fixture-dataset',
    snapshotHashes: {
      state: { sha256: sha256(readFileSync(path.join(root, 'snapshot', 'state.db'))) },
      trajectory: { sha256: sha256(readFileSync(path.join(root, 'snapshot', 'trajectory.db'))) },
    },
    samples: [{ experimentPainId: 'S01', originalPainId: 'cp1' }],
  }));
  const admission = path.join(root, 'admission.json');
  const datasetSha256 = sha256(readFileSync(dataset));
  const snapshotManifestSha256 = sha256(readFileSync(path.join(root, 'snapshot', 'snapshot-manifest.json')));
  writeFileSync(admission, JSON.stringify({
    inputDatasetSha256: datasetSha256,
    evidenceRefs: { inputDatasetSha256: datasetSha256, snapshotManifestSha256 },
    perSample: [{ caseId: 'cp1', hostKind: 'openclaw', sessionId: 's-real', pathReadiness: { PIPELINE_REPLAY: 'READY', EXPECTATION_LABELING: 'READY', BEHAVIOR_BRANCH: 'READY' }, pathBlockers: {} }],
  }));
  return { dataset, admission };
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}
function readAudit(out: string) {
  return JSON.parse(readFileSync(path.join(out, 'historical-lineage-audit.json'), 'utf8'));
}
function parseStdout(result: any) {
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  const lines = result.stdout.trim().split('\n').filter(Boolean);
  expect(lines.length).toBe(1);
  return JSON.parse(lines[0]);
}
function makeRoot() {
  return mkdtempSync(path.join(tmpdir(), 'pd-lineage-'));
}
function expectMarkdownMetricsConsistent(markdown: string, coreMetrics: Record<string, number>, mapping: Record<string, string>) {
  for (const [label, key] of Object.entries(mapping)) {
    expect(markdown, `${label} must come from coreMetrics.${key}`).toContain(`| ${label} | ${coreMetrics[key]} |`);
  }
}

describe('pd-lab historical lineage audit CLI', () => {
  it('fails closed for a legacy-baseline snapshot unless legacy forensic mode is explicit', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const result = runCli(['--snapshot', snapshot, '--out', path.join(root, 'out')]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr).reason).toBe('schema_baseline_incompatible');
    expect(existsSync(path.join(root, 'out'))).toBe(false);
  });

  it('emits explicit degraded legacy-forensic output for the exact override and never verifies sentinel cli independence', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const out = path.join(root, 'out');
    const result = runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']);
    parseStdout(result);
    const audit = readAudit(out);
    expect(audit.snapshotAdmission).toMatchObject({ formality: 'NOT_FORMAL', status: 'DEGRADED', mode: 'LEGACY_FORENSIC' });
    expect(audit.snapshotAdmission.reasons).toContain('snapshot_manifest_missing');
    expect(audit.evidenceAvailability.environmentSnapshots.status).toBe('UNAVAILABLE_OPTIONAL_EVIDENCE');
    expect(audit.evidenceAvailability.exactToolTurnAssociation.status).toBe('UNAVAILABLE_OPTIONAL_EVIDENCE');
    expect(audit.evidenceAvailability.blobStore.status).toBe('UNAVAILABLE_OPTIONAL_EVIDENCE');
    expect(audit.independence.sessions.rawDistinctCount).toBe(2);
    expect(audit.independence.sessions.count).toBe(1);
    expect(audit.independence.sourceGroups.count).toBe(1);
    const cliGroup = audit.sourceGroups.find((row: any) => row.sessionId === 'cli');
    expect(cliGroup.sessionEvidenceStatus).toBe('INVALID_SESSION');
    expect(cliGroup.independent).toBe(false);
    expect(audit.toolAttribution.statusCounts.unavailable_schema_no_turn_id).toBe(1);
    expect(audit.strictCompleteEventComponents.strictCompleteEvents).toBe(0);
    expect(audit.painRowValidation.valid).toBe(2);
    expect(audit.painRowValidation.problemCounts.invalid_reason_type).toBeUndefined();
    expect(audit.integrity.immutability.status).toBe('unchanged');
  });

  it('resolves root input, validates formal full fidelity, verifies blob digests, and counts a strict complete event', () => {
    const root = makeRoot();
    makeSnapshot(root, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    const { dataset, admission } = writeDatasetAndAdmission(root);
    const out = path.join(root, 'out');
    const stdout = parseStdout(runCli(['--snapshot', root, '--out', out, '--dataset', dataset, '--admission-report', admission]));
    expect(stdout.snapshotAdmission).toEqual({ formality: 'FORMAL', status: 'ADMITTED', mode: 'FULL_FIDELITY' });
    const audit = readAudit(out);
    expect(audit.inputs.layout.inputKind).toBe('root');
    expect(audit.blobCoverage.statusCounts.BLOB_CONTENT_VERIFIED).toBe(1);
    expect(audit.blobCoverage.contentStatusCounts.INLINE_CONTENT_PRESENT).toBe(2);
    expect(audit.blobCoverage.verifiedManifestEntries).toBe(1);
    expect(audit.snapshotConsistency.digestFindings).toEqual(expect.arrayContaining([
      { component: 'state', status: 'DIGEST_MATCH' },
      { component: 'trajectory', status: 'DIGEST_MATCH' },
    ]));
    expect(audit.strictCompleteEventComponents.strictCompleteEvents).toBe(1);
    expect(audit.strictCompleteEventComponents.counts).toMatchObject({
      canonicalPainAnchorUnique: 2,
      validHostAttribution: 1,
      verifiedRealSession: 1,
      recoverableConversationContent: 1,
      relevantPrePainToolActionEvidence: 1,
      exactToolTurnAssociation: 1,
      digestValidatedEnvironmentEvidence: 1,
      expectationProbeReady: 1,
      validatedTimeOrdering: 1,
    });
    const cp1 = audit.perPain.find((row: any) => row.canonicalPainId === 'cp1');
    expect(cp1.strictEvidence.strictCompleteEvent).toBe(true);
    expect(cp1.diagnosisLinkage.status).toBe('matched');
    expect(cp1.stateChain).toMatchObject({ runCount: 1, artifactCount: 1, piArtifactCount: 1, principleCandidateCount: 1 });
    expect(audit.coreMetrics.strictCompleteEvents).toBe(1);
    expect(audit.coreMetrics.totalIndependentResearchCases).toBe(1);
    expect(audit.coreMetrics).toMatchObject({
      original_source_groups: 2,
      verified_independent_source_groups: 1,
      candidate_independent_source_groups: 1,
      frozen_sample_source_groups: 1,
    });
    expect(audit.independence.sourceGroups.ids.original_source_groups).toHaveLength(2);
    expect(audit.independence.sourceGroups.ids.verified_independent_source_groups).toHaveLength(1);
    expect(audit.independence.sourceGroups.ids.candidate_independent_source_groups).toEqual(audit.independence.sourceGroups.ids.frozen_sample_source_groups);
  });

  it('accepts direct snapshot-child input and resolves snapshot-report.json from the parent root', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out]));
    const audit = readAudit(out);
    expect(audit.inputs.layout.inputKind).toBe('snapshot-child');
    expect(audit.snapshotAdmission.formality).toBe('FORMAL');
  });

  it('fails closed when a strict snapshot lacks snapshot-manifest.json', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root, { stateVersion: '004', trajectoryVersion: 3 });
    const result = runCli(['--snapshot', snapshot, '--out', path.join(root, 'out')]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr).reason).toBe('snapshot_manifest_missing');
    expect(existsSync(path.join(root, 'out'))).toBe(false);
  });

  it('fails closed for malformed formal manifests even when legacy forensic override is present', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root, { formal: true, malformedManifest: true });
    const result = runCli(['--snapshot', snapshot, '--out', path.join(root, 'out'), '--allow-legacy-baseline', 'state=003,trajectory=2']);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr).reason).toBe('input_invalid_json');
    expect(existsSync(path.join(root, 'out'))).toBe(false);
  });

  it('fails closed for state/trajectory digest mismatch in a formal manifest', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    const manifestPath = path.join(snapshot, 'snapshot-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.components.stateDb.sha256 = '0'.repeat(64);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const result = runCli(['--snapshot', snapshot, '--out', path.join(root, 'out')]);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr).reason).toBe('snapshot_manifest_digest_mismatch');
  });

  it('enforces consistency admission and blob-store capture rules for formal fidelity modes', () => {
    const partialRoot = makeRoot();
    const partialSnapshot = makeSnapshot(partialRoot, { formal: true, stateVersion: '004', trajectoryVersion: 3, consistencyStatus: 'PARTIAL_CONSISTENCY' });
    const partial = runCli(['--snapshot', partialSnapshot, '--out', path.join(partialRoot, 'out')]);
    expect(partial.status).toBe(1);
    expect(JSON.parse(partial.stderr).reason).toBe('snapshot_consistency_unverified');
    expect(existsSync(path.join(partialRoot, 'out'))).toBe(false);

    const invalidRoot = makeRoot();
    const invalidSnapshot = makeSnapshot(invalidRoot, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    const invalidManifestPath = path.join(invalidSnapshot, 'snapshot-manifest.json');
    const invalidManifest = JSON.parse(readFileSync(invalidManifestPath, 'utf8'));
    invalidManifest.consistencyStatus = 'NOT_A_REAL_STATE';
    writeFileSync(invalidManifestPath, JSON.stringify(invalidManifest));
    const invalid = runCli(['--snapshot', invalidSnapshot, '--out', path.join(invalidRoot, 'out')]);
    expect(JSON.parse(invalid.stderr).reason).toBe('snapshot_manifest_invalid_consistency_status');

    const dbOnlyRoot = makeRoot();
    const dbOnlySnapshot = makeSnapshot(dbOnlyRoot, { formal: true, fidelityMode: 'DB_ONLY', stateVersion: '004', trajectoryVersion: 3, consistencyStatus: 'PARTIAL_CONSISTENCY' });
    const dbOnlyOut = path.join(dbOnlyRoot, 'out');
    parseStdout(runCli(['--snapshot', dbOnlySnapshot, '--out', dbOnlyOut]));
    expect(readAudit(dbOnlyOut).snapshotAdmission).toMatchObject({ status: 'ADMITTED', mode: 'DB_ONLY', consistencyStatus: 'PARTIAL_CONSISTENCY' });

    const missingBlobRoot = makeRoot();
    const missingBlobSnapshot = makeSnapshot(missingBlobRoot, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    unlinkSync(path.join(missingBlobSnapshot, 'blob-manifest.json'));
    const missingBlob = runCli(['--snapshot', missingBlobSnapshot, '--out', path.join(missingBlobRoot, 'out')]);
    expect(JSON.parse(missingBlob.stderr).reason).toBe('snapshot_blob_manifest_missing');

    const unsafeRefRoot = makeRoot();
    const unsafeRefSnapshot = makeSnapshot(unsafeRefRoot, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    const unsafeBlobManifestPath = path.join(unsafeRefSnapshot, 'blob-manifest.json');
    const unsafeBlobManifest = JSON.parse(readFileSync(unsafeBlobManifestPath, 'utf8'));
    unsafeBlobManifest.files[0].ref = '../escape';
    writeFileSync(unsafeBlobManifestPath, JSON.stringify(unsafeBlobManifest));
    const unsafeSnapshotManifestPath = path.join(unsafeRefSnapshot, 'snapshot-manifest.json');
    const unsafeSnapshotManifest = JSON.parse(readFileSync(unsafeSnapshotManifestPath, 'utf8'));
    unsafeSnapshotManifest.components.blobStore.manifestSha256 = sha256(readFileSync(unsafeBlobManifestPath));
    writeFileSync(unsafeSnapshotManifestPath, JSON.stringify(unsafeSnapshotManifest));
    const unsafeRef = runCli(['--snapshot', unsafeRefSnapshot, '--out', path.join(unsafeRefRoot, 'out')]);
    expect(JSON.parse(unsafeRef.stderr).reason).toBe('blob_manifest_invalid_structure');
  });

  it('exposes snapshot-report database digest mismatch as non-authoritative corroboration failure', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    const reportPath = path.join(root, 'snapshot-report.json');
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    report.snapshots.state.sha256 = '0'.repeat(64);
    writeFileSync(reportPath, JSON.stringify(report));
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out]));
    const audit = readAudit(out);
    expect(audit.snapshotAdmission).toMatchObject({ formality: 'FORMAL', status: 'ADMITTED', mode: 'FULL_FIDELITY' });
    expect(audit.snapshotConsistency.digestFindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'state', status: 'DIGEST_MISMATCH' }),
      { component: 'trajectory', status: 'DIGEST_MATCH' },
    ]));
    expect(audit.snapshotConsistency.corroboration.status).toBe('NOT_CORROBORATED');
    expect(audit.snapshotConsistency.corroboration.problems).toContain('digest_binding_mismatch');
  });

  it('keeps the manifest authoritative when snapshot-report consistency disagrees', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    const reportPath = path.join(root, 'snapshot-report.json');
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    report.consistency.status = 'PARTIAL_CONSISTENCY';
    writeFileSync(reportPath, JSON.stringify(report));
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out]));
    const audit = readAudit(out);
    expect(audit.snapshotAdmission).toMatchObject({ formality: 'FORMAL', status: 'ADMITTED', consistencyStatus: 'CONSISTENT_WITHIN_WINDOW' });
    expect(audit.snapshotConsistency.corroboration.status).toBe('NOT_CORROBORATED');
    expect(audit.snapshotConsistency.corroboration.problems).toContain('consistency_declaration_mismatch');
  });

  it('fails closed on ambiguous layout while treating a missing snapshot-report as unavailable corroboration', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    writeFileSync(path.join(root, 'state.db'), readFileSync(path.join(snapshot, 'state.db')));
    writeFileSync(path.join(root, 'trajectory.db'), readFileSync(path.join(snapshot, 'trajectory.db')));
    const ambiguous = runCli(['--snapshot', root, '--out', path.join(root, 'out')]);
    expect(JSON.parse(ambiguous.stderr).reason).toBe('snapshot_layout_ambiguous');

    const root2 = makeRoot();
    const snapshot2 = makeSnapshot(root2, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    unlinkSync(path.join(root2, 'snapshot-report.json'));
    const out2 = path.join(root2, 'out');
    parseStdout(runCli(['--snapshot', snapshot2, '--out', out2]));
    const audit = readAudit(out2);
    expect(audit.snapshotAdmission).toMatchObject({ formality: 'FORMAL', status: 'ADMITTED', mode: 'FULL_FIDELITY' });
    expect(audit.snapshotConsistency.corroboration).toMatchObject({ status: 'NOT_CORROBORATED', availability: 'UNAVAILABLE' });
    expect(audit.snapshotConsistency.corroboration.problems).toContain('snapshot_report_missing');
    expect(audit.evidenceAvailability.snapshotReport.status).toBe('UNAVAILABLE_OPTIONAL_EVIDENCE');
  });

  it('validates exact writer lineage contracts instead of accepting a diagnostician-shaped row', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const state = new Database(path.join(snapshot, 'state.db'));
    state.prepare('UPDATE tasks SET input_ref = ? WHERE task_id = ?').run('wrong-input-ref', 'diagnosis_cp1');
    state.close();
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']));
    const audit = readAudit(out);
    const cp1 = audit.perPain.find((row: any) => row.canonicalPainId === 'cp1');
    expect(cp1.diagnosisLinkage.status).toBe('lineage_mismatch');
    expect(cp1.diagnosisLinkage.taskContractProblems).toContain('input_ref_source_pain_mismatch');
    expect(audit.stateChainValidation.tasks.malformedDiagnosticianTasks).toBe(1);
    expect(audit.diagnosisLinkage.painToDiagnosis.statusCounts.matched).toBeUndefined();
    const diagnosisRow = audit.diagnosisLinkage.painDiagnosisToPain.items.find((item: any) => item.painId === 'cp1');
    expect(diagnosisRow.status).toBe('lineage_mismatch');
  });

  it('treats pain_events.runtime_task_id as corroboration rather than the lineage invariant', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const trajectory = new Database(path.join(snapshot, 'trajectory.db'));
    trajectory.prepare("UPDATE pain_events SET runtime_task_id = 'foreign-runtime-task' WHERE canonical_pain_id = 'cp1'").run();
    trajectory.close();
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']));
    const audit = readAudit(out);
    const cp1 = audit.perPain.find((row: any) => row.canonicalPainId === 'cp1');
    expect(cp1.diagnosisLinkage.status).toBe('matched');
    expect(cp1.diagnosisLinkage.runtimeBacklinkStatus).toBe('conflicts_with_persisted_diagnosis_rows');
    expect(audit.diagnosisLinkage.painDiagnosisToPain.items.find((row: any) => row.painId === 'cp1').status).toBe('matched');
  });

  it('pain_diagnoses strong chain distinguishes incomplete evidence, true mismatches, and missing anchors', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const state = new Database(path.join(snapshot, 'state.db'));
    const insertTask = state.prepare('INSERT INTO tasks(task_id,task_kind,status,created_at,updated_at,lease_owner,lease_expires_at,attempt_count,max_attempts,last_error,input_ref,result_ref,diagnostic_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const addTask = (taskId: string, kind: string, inputRef: string | null, diagnostic: unknown) => {
      insertTask.run(taskId, kind, 'succeeded', '2026-11-01T10:03:00.000Z', '2026-11-01T10:03:01.000Z', null, null, 1, 3, null, inputRef, null, JSON.stringify(diagnostic));
    };
    addTask('task-null-input', 'diagnostician', null, { sourcePainId: 'cp-null-input', evidence: [] });
    addTask('task-incomplete-payload', 'diagnostician', 'cp-incomplete-payload', null);
    addTask('task-source-conflict', 'diagnostician', 'cp-source-conflict', { sourcePainId: 'cp-other', evidence: [] });
    addTask('task-wrong-kind', 'worker', 'cp-wrong-kind', { sourcePainId: 'cp-wrong-kind', evidence: [] });
    const insertDiagnosis = state.prepare('INSERT INTO pain_diagnoses VALUES (?,?,?,?,?,?,?,?,?,?)');
    const addDiagnosis = (painId: string, taskId: string) => {
      insertDiagnosis.run(`${taskId}::diag-chain`, painId, taskId, 'diag-chain', 'Design', 'redacted root cause', JSON.stringify([{ sourceRef: 'pain:1', note: 'redacted' }]), 0.8, null, '2026-11-01T10:03:02.000Z');
    };
    addDiagnosis('cp-null-input', 'task-null-input');
    addDiagnosis('cp-incomplete-payload', 'task-incomplete-payload');
    addDiagnosis('cp-source-conflict', 'task-source-conflict');
    addDiagnosis('cp-wrong-kind', 'task-wrong-kind');
    addDiagnosis('cp-missing-task', 'missing-task');
    addDiagnosis('cp-no-pain', 'diagnosis_cp1');
    state.close();
    const trajectory = new Database(path.join(snapshot, 'trajectory.db'));
    const insertPain = trajectory.prepare('INSERT INTO pain_events(session_id,source,score,reason,severity,origin,confidence,text,canonical_pain_id,runtime_task_id,host_kind,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const canonical of ['cp-null-input', 'cp-incomplete-payload', 'cp-source-conflict', 'cp-wrong-kind', 'cp-missing-task']) {
      insertPain.run('cli', 'manual', 50, 'redacted', 'moderate', 'user_explicit', 1, 'SECRET-CHAIN', canonical, null, null, '2026-11-01T10:03:00.000Z');
    }
    trajectory.close();
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']));
    const audit = readAudit(out);
    const byPain = new Map<string, any>(audit.diagnosisLinkage.painDiagnosisToPain.items.map((row: any) => [row.painId, row]));
    expect(byPain.get('cp-null-input').status).toBe('incomplete_lineage_evidence');
    expect(byPain.get('cp-null-input').status).not.toBe('lineage_mismatch');
    expect(byPain.get('cp-incomplete-payload').status).toBe('incomplete_lineage_evidence');
    expect(byPain.get('cp-source-conflict')).toMatchObject({ status: 'lineage_mismatch', mismatchFields: ['diagnostic_json.sourcePainId'] });
    expect(byPain.get('cp-wrong-kind').status).toBe('invalid_task_kind');
    expect(byPain.get('cp-missing-task').status).toBe('missing_task_anchor');
    expect(byPain.get('cp-no-pain').status).toBe('missing_pain_anchor');
    expect(audit.perPain.find((row: any) => row.canonicalPainId === 'cp-null-input').diagnosisLinkage.status).toBe('incomplete_lineage_evidence');
  });

  it('classifies sentinel unknown, missing-session, and same-instant-only sessions without inflating independence', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const trajectory = new Database(path.join(snapshot, 'trajectory.db'));
    trajectory.prepare('INSERT INTO sessions VALUES (?,?,?)').run('unknown', '2026-11-01T09:00:00.000Z', '2026-11-01T10:05:00.000Z');
    const insertPain = trajectory.prepare('INSERT INTO pain_events(session_id,source,score,reason,severity,origin,confidence,text,canonical_pain_id,runtime_task_id,host_kind,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    insertPain.run('unknown', 'manual', 50, 'redacted', 'moderate', 'user_explicit', 1, 'SECRET-UNKNOWN', 'cp-unknown', null, null, '2026-11-01T10:03:00.000Z');
    insertPain.run('missing-session', 'manual', 50, 'redacted', 'moderate', 'user_explicit', 1, 'SECRET-MISSING', 'cp-missing-session', null, null, '2026-11-01T10:03:00.000Z');
    insertPain.run('', 'manual', 50, 'redacted', 'moderate', 'user_explicit', 1, 'SECRET-EMPTY-SESSION', 'cp-empty-session', null, null, '2026-11-01T10:03:00.000Z');
    insertPain.run('s-real', 'manual', 50, 'redacted', 'moderate', 'user_explicit', 1, 'SECRET-SAME-INSTANT', 'cp-same-instant', null, 'openclaw', '2026-11-01T09:59:00.000Z');
    trajectory.close();
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']));
    const audit = readAudit(out);
    const byId = new Map<string, any>(audit.perPain.map((row: any) => [row.canonicalPainId, row]));
    expect(byId.get('cp-unknown').sessionEvidence).toMatchObject({ status: 'INVALID_SESSION', reason: 'sentinel_session_id' });
    expect(byId.get('cp-missing-session').sessionEvidence).toMatchObject({ status: 'MISSING_SESSION', reason: 'missing_session_row' });
    expect(byId.get('cp-empty-session').sessionEvidence).toMatchObject({ status: 'INVALID_SESSION', reason: 'missing_or_malformed_session_id' });
    expect(byId.get('cp-same-instant').sessionEvidence.status).toBe('UNBOUND_SESSION');
    expect(byId.get('cp-same-instant').sessionEvidence.reason).toBe('ordering_unproven_same_instant_only');
    expect(audit.independence.sessions.count).toBe(1);
    expect(audit.coreMetrics.invalidSessionPainRows).toBe(3);
    expect(audit.coreMetrics.missingSessionPainRows).toBe(1);
    expect(audit.coreMetrics.unboundSessionPainRows).toBe(1);
  });

  it('does not count trajectory rows before the session start as independent session evidence', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const trajectory = new Database(path.join(snapshot, 'trajectory.db'));
    trajectory.prepare("UPDATE sessions SET started_at = '2026-11-01T09:59:45.000Z' WHERE session_id = 's-real'").run();
    trajectory.close();
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']));
    const audit = readAudit(out);
    const cp1 = audit.perPain.find((row: any) => row.canonicalPainId === 'cp1');
    expect(cp1.sessionEvidence.status).toBe('UNBOUND_SESSION');
    expect(cp1.strictEvidence.verifiedRealSession).toBe(false);
    expect(audit.independence.sessions.count).toBe(0);
  });

  it('does not inherit probe readiness on a legacy snapshot that cannot digest-bind the admission report', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const dataset = path.join(root, 'dataset.json');
    writeFileSync(dataset, JSON.stringify({
      snapshotHashes: {
        state: { sha256: sha256(readFileSync(path.join(snapshot, 'state.db'))) },
        trajectory: { sha256: sha256(readFileSync(path.join(snapshot, 'trajectory.db'))) },
      },
      samples: [{ experimentPainId: 'S01', originalPainId: 'cp1' }],
    }));
    const datasetSha256 = sha256(readFileSync(dataset));
    const admission = path.join(root, 'admission.json');
    writeFileSync(admission, JSON.stringify({
      inputDatasetSha256: datasetSha256,
      evidenceRefs: { inputDatasetSha256: datasetSha256, snapshotManifestSha256: '1'.repeat(64) },
      perSample: [{ caseId: 'S01', pathReadiness: { PIPELINE_REPLAY: 'READY', EXPECTATION_LABELING: 'READY', BEHAVIOR_BRANCH: 'READY' }, pathBlockers: {} }],
    }));
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--dataset', dataset, '--admission-report', admission, '--allow-legacy-baseline', 'state=003,trajectory=2']));
    const audit = readAudit(out);
    expect(audit.evidenceAvailability.expectationProbe).toMatchObject({ status: 'UNAVAILABLE_OPTIONAL_EVIDENCE', binding: 'UNBOUND_SNAPSHOT_MANIFEST_MISSING' });
    expect(audit.researchSummary.expectationLabeling.probeReady).toBe(0);
    expect(audit.perPain.find((row: any) => row.canonicalPainId === 'cp1').researchPaths.expectationLabeling.status).toBe('unavailable_probe_input');
    expect(audit.perPain.find((row: any) => row.canonicalPainId === 'cp1').researchPaths.pipelineReplay.status).not.toBe('probe_ready');
  });

  it('validates pain_diagnoses rows including idempotency id, category, confidence, evidence shape, and anchors', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const state = new Database(path.join(snapshot, 'state.db'));
    state.prepare('UPDATE pain_diagnoses SET id = ?, confidence = ?, evidence_json = ? WHERE pain_id = ?').run('bad-id', 2, '{bad json', 'cp1');
    state.close();
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']));
    const audit = readAudit(out);
    const row = audit.diagnosisLinkage.painDiagnosisToPain.items.find((item: any) => item.painId === 'cp1');
    expect(row.status).toBe('matched');
    expect(row.problems).toEqual(expect.arrayContaining(['idempotency_id_mismatch', 'invalid_confidence', 'invalid_evidence_json']));
  });

  it('does not verify blob evidence when the blob payload is missing or digest-mismatched', () => {
    for (const blobDigest of ['mismatch', 'missing-file'] as const) {
      const root = makeRoot();
      const snapshot = makeSnapshot(root, { formal: true, stateVersion: '004', trajectoryVersion: 3, blobDigest });
      const { dataset, admission } = writeDatasetAndAdmission(root);
      const out = path.join(root, 'out');
      parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--dataset', dataset, '--admission-report', admission]));
      const audit = readAudit(out);
      expect(audit.snapshotAdmission.status).toBe('DEGRADED');
      expect(audit.snapshotAdmission.reasons).toContain('blob_payload_integrity_failed');
      expect(audit.blobCoverage.verifiedManifestEntries).toBe(0);
      expect(audit.blobCoverage.statusCounts[blobDigest === 'mismatch' ? 'BLOB_REFERENCE_UNVERIFIED' : 'BLOB_MISSING']).toBe(1);
      expect(audit.strictCompleteEventComponents.counts.recoverableConversationContent).toBe(0);
      expect(audit.strictCompleteEventComponents.strictCompleteEvents).toBe(0);
    }
  });

  it('does not verify a blob when the manifest byte count disagrees with the file bytes', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    const blobManifestPath = path.join(snapshot, 'blob-manifest.json');
    const blobManifest = JSON.parse(readFileSync(blobManifestPath, 'utf8'));
    blobManifest.files[0].bytes += 1;
    writeFileSync(blobManifestPath, JSON.stringify(blobManifest));
    const snapshotManifestPath = path.join(snapshot, 'snapshot-manifest.json');
    const snapshotManifest = JSON.parse(readFileSync(snapshotManifestPath, 'utf8'));
    snapshotManifest.components.blobStore.manifestSha256 = sha256(readFileSync(blobManifestPath));
    writeFileSync(snapshotManifestPath, JSON.stringify(snapshotManifest));
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out]));
    const audit = readAudit(out);
    expect(audit.blobCoverage.statusCounts.BLOB_REFERENCE_UNVERIFIED).toBe(1);
    expect(audit.blobCoverage.payloadFailures).toEqual([expect.objectContaining({ status: 'BLOB_REFERENCE_UNVERIFIED', failureKind: 'byte_count_mismatch' })]);
    expect(audit.blobCoverage.verifiedManifestEntries).toBe(0);
  });

  it('marks blob references unavailable in a formal DB_ONLY snapshot instead of counting them as verified zeros', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root, { formal: true, fidelityMode: 'DB_ONLY', stateVersion: '004', trajectoryVersion: 3 });
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out]));
    const audit = readAudit(out);
    expect(audit.snapshotAdmission).toMatchObject({ formality: 'FORMAL', status: 'ADMITTED', mode: 'DB_ONLY' });
    expect(audit.blobCoverage.availability.status).toBe('NOT_EVALUATED');
    expect(audit.blobCoverage.statusCounts.BLOB_REFERENCE_UNVERIFIED).toBe(1);
    expect(audit.blobCoverage.statusCounts.BLOB_CONTENT_VERIFIED).toBeUndefined();
  });

  it('distinguishes unsafe/unverified references, missing blob references, inline content, and missing content', () => {
    for (const [name, ref, expected] of [
      ['unsafe-ref', '../outside', 'BLOB_REFERENCE_UNVERIFIED'],
      ['manifest-missing-ref', 'blob-not-in-manifest', 'BLOB_MISSING'],
    ] as const) {
      const root = makeRoot();
      const snapshot = makeSnapshot(root, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
      const trajectory = new Database(path.join(snapshot, 'trajectory.db'));
      trajectory.prepare("UPDATE user_turns SET blob_ref = ? WHERE session_id = 's-real'").run(ref);
      trajectory.prepare('INSERT INTO user_turns(session_id,turn_index,raw_text,blob_ref,raw_excerpt,correction_detected,correction_cue,references_assistant_turn_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run('s-real', 2, null, null, 'excerpt', 0, null, null, '2026-11-01T09:59:10.000Z');
      trajectory.close();
      rebindSnapshotDbDigests(root, snapshot);
      const out = path.join(root, 'out');
      parseStdout(runCli(['--snapshot', snapshot, '--out', out]));
      const audit = readAudit(out);
      expect(audit.blobCoverage.statusCounts[expected], name).toBe(1);
      expect(audit.blobCoverage.contentStatusCounts.INLINE_CONTENT_PRESENT).toBe(2);
      expect(audit.blobCoverage.contentStatusCounts.CONTENT_MISSING).toBe(1);
      expect(audit.blobCoverage.contentStatusCounts.BLOB_CONTENT_VERIFIED).toBeUndefined();
    }
  });

  it('requires environment digest evidence and exact turn association for strict complete events', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root, { formal: true, stateVersion: '004', trajectoryVersion: 3, omitEnvironment: true });
    const { dataset, admission } = writeDatasetAndAdmission(root);
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--dataset', dataset, '--admission-report', admission]));
    const audit = readAudit(out);
    expect(audit.strictCompleteEventComponents.counts.digestValidatedEnvironmentEvidence).toBe(0);
    expect(audit.strictCompleteEventComponents.counts.exactToolTurnAssociation).toBe(1);
    expect(audit.strictCompleteEventComponents.strictCompleteEvents).toBe(0);
  });

  it('keeps strict events incomplete when tool host evidence is irrelevant or environment payload digest is invalid', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    const trajectory = new Database(path.join(snapshot, 'trajectory.db'));
    trajectory.prepare("UPDATE tool_calls SET host_kind = 'codex' WHERE session_id = 's-real'").run();
    trajectory.prepare("UPDATE environment_snapshots SET payload_sha256 = ? WHERE session_id = 's-real'").run('0'.repeat(64));
    trajectory.close();
    rebindSnapshotDbDigests(root, snapshot);
    const { dataset, admission } = writeDatasetAndAdmission(root);
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--dataset', dataset, '--admission-report', admission]));
    const audit = readAudit(out);
    expect(audit.strictCompleteEventComponents.counts).toMatchObject({
      relevantPrePainToolActionEvidence: 0,
      exactToolTurnAssociation: 0,
      digestValidatedEnvironmentEvidence: 0,
    });
    expect(audit.environmentSnapshotValidation.contractInvalid).toBe(1);
    expect(audit.environmentSnapshotValidation.problemCounts.payload_digest_mismatch).toBe(1);
    expect(audit.strictCompleteEventComponents.strictCompleteEvents).toBe(0);
  });

  it('fails closed for a missing required DB object or column', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const state = new Database(path.join(snapshot, 'state.db'));
    state.exec('DROP TABLE pain_diagnoses');
    state.close();
    const result = runCli(['--snapshot', snapshot, '--out', path.join(root, 'out'), '--allow-legacy-baseline', 'state=003,trajectory=2']);
    expect(result.status).toBe(1);
    const failure = JSON.parse(result.stderr);
    expect(failure.reason).toBe('required_db_object_missing');
    expect(failure.missing).toEqual(expect.arrayContaining([expect.objectContaining({ db: 'state', object: 'pain_diagnoses', classification: 'required' })]));
    expect(existsSync(path.join(root, 'out'))).toBe(false);
  });

  it('fails closed for malformed optional inputs and snapshot digest mismatches before writing output', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    const badDataset = path.join(root, 'bad-dataset.json');
    writeFileSync(badDataset, '{not json');
    const malformed = runCli(['--snapshot', snapshot, '--out', path.join(root, 'out-bad-json'), '--dataset', badDataset]);
    expect(JSON.parse(malformed.stderr).reason).toBe('input_invalid_json');
    expect(existsSync(path.join(root, 'out-bad-json'))).toBe(false);

    const missingInput = runCli(['--snapshot', snapshot, '--out', path.join(root, 'out-missing-input'), '--inventory', path.join(root, 'does-not-exist.json')]);
    expect(JSON.parse(missingInput.stderr).reason).toBe('input_file_missing');
    expect(existsSync(path.join(root, 'out-missing-input'))).toBe(false);

    const { dataset } = writeDatasetAndAdmission(root);
    const parsed = JSON.parse(readFileSync(dataset, 'utf8'));
    parsed.snapshotHashes.trajectory.sha256 = '0'.repeat(64);
    writeFileSync(dataset, JSON.stringify(parsed));
    const mismatch = runCli(['--snapshot', snapshot, '--out', path.join(root, 'out-mismatch'), '--dataset', dataset]);
    expect(JSON.parse(mismatch.stderr).reason).toBe('input_snapshot_digest_mismatch');
    expect(existsSync(path.join(root, 'out-mismatch'))).toBe(false);
  });

  it('keeps stdout strict JSON, preserves source DB hashes, and emits no raw pain/user/assistant/tool bodies', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const stateBefore = sha256(readFileSync(path.join(snapshot, 'state.db')));
    const trajectoryBefore = sha256(readFileSync(path.join(snapshot, 'trajectory.db')));
    const out = path.join(root, 'out');
    const stdout = parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']));
    expect(stdout.ok).toBe(true);
    expect(sha256(readFileSync(path.join(snapshot, 'state.db')))).toBe(stateBefore);
    expect(sha256(readFileSync(path.join(snapshot, 'trajectory.db')))).toBe(trajectoryBefore);
    const audit = readAudit(out);
    expect(audit.integrity.immutability).toMatchObject({ status: 'unchanged', stagedReadonlyCopies: true });
    const serialized = JSON.stringify(audit);
    for (const secret of ['SECRET-PAIN-BODY', 'SECRET-PAIN-BODY-2', 'SECRET-USER-LONG-BODY', 'SECRET-ASSISTANT-BODY', 'SECRET-CLI-USER', 'SECRET-PARAMS', 'SECRET-RESULT']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('separates trajectory-context candidates from conservative strong-lineage candidates', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root, { formal: true, stateVersion: '004', trajectoryVersion: 3 });
    const trajectory = new Database(path.join(snapshot, 'trajectory.db'));
    trajectory.prepare('INSERT INTO pain_events(session_id,source,score,reason,severity,origin,confidence,text,canonical_pain_id,runtime_task_id,host_kind,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('s-real', 'automatic_detector', 70, 'redacted pain', 'severe', 'system_infer', 0.8, 'SECRET-NO-LINEAGE', 'cp-no-lineage', null, 'openclaw', '2026-11-01T10:02:30.000Z');
    trajectory.close();
    const manifestPath = path.join(snapshot, 'snapshot-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.components.trajectoryDb.sha256 = sha256(readFileSync(path.join(snapshot, 'trajectory.db')));
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out]));
    const audit = readAudit(out);
    const row = audit.perPain.find((item: any) => item.canonicalPainId === 'cp-no-lineage');
    expect(row.researchPaths.pipelineReplay.status).toBe('trajectory_context_candidate');
    expect(row.diagnosisLinkage.status).toBe('missing_pain_diagnosis_row');
    expect(audit.coreMetrics.pipelineReplayTrajectoryContextCandidatesTotal).toBe(2);
    expect(audit.coreMetrics.pipelineReplayStrongLineageCandidatesTotal).toBe(1);
    expect(audit.coreMetrics.totalIndependentResearchCases).toBe(1);
  });

  it('fails closed for a non-empty WAL sidecar instead of consuming unbound bytes', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    writeFileSync(path.join(snapshot, 'trajectory.db-wal'), Buffer.from('unbound wal bytes'));
    const result = runCli(['--snapshot', snapshot, '--out', path.join(root, 'out'), '--allow-legacy-baseline', 'state=003,trajectory=2']);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    const failure = JSON.parse(result.stderr);
    expect(failure.reason).toBe('snapshot_wal_unbound');
    expect(existsSync(path.join(root, 'out'))).toBe(false);
  });

  it('write-once output refuses a second run at the same output directory', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']));
    const second = runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']);
    expect(second.status).toBe(1);
    expect(second.stdout).toBe('');
    expect(JSON.parse(second.stderr).reason).toBe('out_already_exists');
  });

  it('markdown core-metric consistency helper validates generated markdown against JSON coreMetrics', () => {
    const root = makeRoot();
    const snapshot = makeSnapshot(root);
    const out = path.join(root, 'out');
    parseStdout(runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']));
    const audit = readAudit(out);
    const mapping = {
      'Pain rows': 'painEventsTotal',
      'Strict complete events': 'strictCompleteEvents',
      'Independent source groups': 'independentSourceGroups',
      'Pipeline-insufficient rows': 'pipelineInsufficientRows',
    } as const;
    const markdown = Object.entries(mapping).map(([label, key]) => `| ${label} | ${audit.coreMetrics[key]} |`).join('\n');
    expectMarkdownMetricsConsistent(markdown, audit.coreMetrics, mapping);
    const drifted = markdown.replace(`| Pain rows | ${audit.coreMetrics.painEventsTotal} |`, '| Pain rows | 999 |');
    expect(() => expectMarkdownMetricsConsistent(drifted, audit.coreMetrics, mapping)).toThrow();
  });
});

describe('TC-05: environment snapshot v1/v2 allowlist and diagnostic failure classification', () => {
  async function loadAuditExports() {
    const pkgJsonUrl = pathToFileURL(path.resolve(TEST_DIR, '../../package.json')).href;
    const src = readFileSync(CLI, 'utf8')
      .replace(
        'const require = createRequire(import.meta.url);',
        `const require = createRequire(${JSON.stringify(pkgJsonUrl)});`,
      )
      .replace(/\nmain\(\);\s*$/, '\n');
    const dir = makeRoot();
    const tmpModule = path.join(dir, 'historical-lineage-audit.exports.mjs');
    writeFileSync(tmpModule, src, 'utf8');
    try {
      return await import(pathToFileURL(tmpModule).href);
    } finally {
      try { unlinkSync(tmpModule); } catch { /* ignore cleanup errors */ }
    }
  }

  function makeEnvRow(schemaVersion: string, extraPayload: Record<string, unknown> = {}) {
    const basePayload = {
      hostKind: 'openclaw',
      hostVersion: 'host-test',
      runtimeVersion: 'runtime-test',
      agentConfigDigest: 'a'.repeat(64),
      modelConfigDigest: 'b'.repeat(64),
      repoCommit: 'commit-sha',
      workspaceStateDigest: 'c'.repeat(64),
      featureFlagsDigest: 'd'.repeat(64),
      ...extraPayload,
    };
    const payloadJson = JSON.stringify(basePayload);
    return {
      capture_kind: 'session_start',
      capture_schema_version: schemaVersion,
      captured_at: '2026-11-01T09:59:50.000Z',
      host_kind: 'openclaw',
      host_version: 'host-test',
      runtime_version: 'runtime-test',
      agent_config_digest: 'a'.repeat(64),
      model_config_digest: 'b'.repeat(64),
      repo_commit: 'commit-sha',
      workspace_state_digest: 'c'.repeat(64),
      feature_flags_digest: 'd'.repeat(64),
      payload_json: payloadJson,
      payload_sha256: sha256(payloadJson),
    };
  }

  it('accepts pd-environment-snapshot.v1 (8 base keys) and v2 (base keys with optional opportunityId and authorizationGenerationDigest)', async () => {
    const { environmentSnapshotProblems } = await loadAuditExports();

    const v1 = environmentSnapshotProblems(makeEnvRow('pd-environment-snapshot.v1'));
    expect(v1.problems).toEqual([]);
    expect(v1.payloadDigestValid).toBe(true);

    const v2BaseOnly = environmentSnapshotProblems(makeEnvRow('pd-environment-snapshot.v2'));
    expect(v2BaseOnly.problems).toEqual([]);
    expect(v2BaseOnly.payloadDigestValid).toBe(true);

    const v2Full = environmentSnapshotProblems(
      makeEnvRow('pd-environment-snapshot.v2', {
        opportunityId: 'opp-20261229-001',
        authorizationGenerationDigest: 'e'.repeat(64),
      }),
    );
    expect(v2Full.problems).toEqual([]);
    expect(v2Full.payloadDigestValid).toBe(true);
  });

  it('rejects invalid opportunityId, malformed authorizationGenerationDigest, and unknown extra keys under v2', async () => {
    const { environmentSnapshotProblems } = await loadAuditExports();

    const badOppIdEmpty = environmentSnapshotProblems(
      makeEnvRow('pd-environment-snapshot.v2', { opportunityId: '' }),
    );
    expect(badOppIdEmpty.problems).toContain('payload_opportunityId_invalid_type');

    const badOppIdType = environmentSnapshotProblems(
      makeEnvRow('pd-environment-snapshot.v2', { opportunityId: 123 }),
    );
    expect(badOppIdType.problems).toContain('payload_opportunityId_invalid_type');

    const badAuthDigest = environmentSnapshotProblems(
      makeEnvRow('pd-environment-snapshot.v2', { authorizationGenerationDigest: 'NOT-HEX-64' }),
    );
    expect(badAuthDigest.problems).toContain('payload_authorizationGenerationDigest_invalid_type');

    const unknownKey = environmentSnapshotProblems(
      makeEnvRow('pd-environment-snapshot.v2', { unexpectedField: 'should-reject' }),
    );
    expect(unknownKey.problems).toContain('payload_allowlist_shape_mismatch');
  });

  it('maps diagnostic failure signals to all 7 DIAGNOSTIC_FAILURE_CATEGORIES', async () => {
    const { classifyDiagnosticFailure, DIAGNOSTIC_FAILURE_CATEGORIES } = await loadAuditExports();

    expect(DIAGNOSTIC_FAILURE_CATEGORIES).toEqual([
      'MODEL_FABRICATED',
      'TRUNCATION_OMISSION',
      'FORMAT_DRIFT',
      'MAPPING_ERROR',
      'INPUT_UNRECOVERABLE',
      'RATE_LIMITED',
      'EXECUTION_ERROR',
    ]);

    const cases: Array<[string, Record<string, unknown>, Array<Record<string, unknown>>]> = [
      ['MODEL_FABRICATED', { last_error: 'validation_failed', diagnostic_json: JSON.stringify({ lastValidatorErrors: ['evidence_ref_unbound: pain_999'] }) }, [{ input_payload: JSON.stringify({ orderedEvidenceIds: ['ev-1'] }) }]],
      ['TRUNCATION_OMISSION', { last_error: 'validation_failed', diagnostic_json: JSON.stringify({ lastValidatorErrors: ['evidence_ref_unbound: context truncated'] }) }, []],
      ['FORMAT_DRIFT', { last_error: 'schema_error', diagnostic_json: JSON.stringify({ lastValidatorErrors: ['invalid json format'] }) }, []],
      ['MAPPING_ERROR', { last_error: 'validation_failed', diagnostic_json: JSON.stringify({ lastValidatorErrors: ['evidence_ref_unbound: alias map mismatch'] }) }, []],
      ['INPUT_UNRECOVERABLE', { last_error: 'context_assembly_failed' }, []],
      ['RATE_LIMITED', { last_error: 'rate_limit' }, [{ reason: 'http 429', error_category: 'transient' }]],
      ['EXECUTION_ERROR', { last_error: 'worker_crashed' }, [{ reason: 'unexpected_exit', error_category: 'runtime' }]],
    ];

    const seen = new Set<string>();
    for (const [expected, task, runs] of cases) {
      const actual = classifyDiagnosticFailure(task, runs);
      expect(actual).toBe(expected);
      seen.add(actual);
    }
    expect(seen.size).toBe(DIAGNOSTIC_FAILURE_CATEGORIES.length);
  });
});
