import { join } from 'node:path';
import { loadLedger } from '@principles/core/principle-tree-ledger';
import {
  candidateIdFromDreamerSeed, computeArtifactDigest, createPITaskDiagnosticJson, ownerBrief,
  PDRuntimeError, PrincipleTreeLedgerAdapter, resolveLedgerActivationId, SqliteConnection, SqlitePIArtifactStore,
  type BriefSubjectRows, type RuntimeStateManager,
} from '@principles/core/runtime';
import { loadFeatureFlagFromConfig } from './pd-config.js';
import { createConsentLedgerSourceMaterialAuthorization } from './source-material-authorization.js';

function record(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
function field(row: unknown, key: string): string | null {
  if (!record(row) || !Object.hasOwn(row,key)) return null;
  const value = row[key];
  return typeof value === 'string' ? value : null;
}
function parse(text: string | null): unknown { return text === null ? null : JSON.parse(text); }
const enabled = (workspace: string) => loadFeatureFlagFromConfig(workspace,'owner_brief_generation').enabled;

// The scan, dispatch and Console all resolve the exact same revision and source set.
export async function snapshot(workspace: string, connection: SqliteConnection, approvalId: string): Promise<(ReturnType<typeof ownerBrief.prepare> & {rows:BriefSubjectRows;authorize:()=>void;artifactDigest:string})|null> {
  const db = connection.getDb();
  const row: unknown = db.prepare("SELECT artifact_id,channel FROM approvals WHERE approval_id=? AND status='pending'").get(approvalId);
  const channel = field(row,'channel');
  const id = field(row,'artifact_id');
  if (!id || (channel !== 'prompt' && channel !== 'code_tool_hook' && channel !== 'defer_archive')) return null;
  const store = new SqlitePIArtifactStore(connection);
  const artifact = await store.getArtifactById(id);
  if (!artifact || artifact.validationStatus !== 'validated') return null;
  const dir = join(workspace,'.state');
  const ledger = new PrincipleTreeLedgerAdapter({ stateDir: dir });
  const task = (key: string): unknown => db.prepare('SELECT task_kind, diagnostic_json FROM tasks WHERE task_id=?').get(key);
  const resolved = await resolveLedgerActivationId(artifact,{
    ledger, getCandidateKind: async key => field(db.prepare('SELECT recommendation_kind FROM principle_candidates WHERE candidate_id=?').get(key),'recommendation_kind') ?? undefined,
    getArtifactById: key => store.getArtifactById(key),
    getTaskDiagnosticJson: key => field(task(key),'diagnostic_json'),
  });
  if (resolved.status !== 'resolved') return null;
  const { principleId } = resolved;
  const tree = loadLedger(dir).tree.principles;
  const self = tree[principleId];
  if (!self || !Array.isArray(self.derivedFromPainIds)) return null;
  const pending = new Set(db.prepare("SELECT DISTINCT p.source_principle_id AS id FROM approvals a JOIN pi_artifacts p ON p.artifact_id=a.artifact_id WHERE a.status='pending'").all().map(r => field(r,'id')));
  const refs = new Set<string>();
  const candidates = new Set<string>();
  let scribe: string | null = channel === 'code_tool_hook' ? null : artifact.contentJson;
  let evaluator: string | null = null;
  const visited = new Set<string>();
  const queue = [id];
  for (const key of queue) {
    if (visited.has(key)) continue;
    if (visited.size >= 128) throw new Error('owner_brief_lineage_limit');
    visited.add(key);
    const source = key === id ? artifact : await store.getArtifactById(key);
    if (!source) throw new Error('owner_brief_missing_lineage');
    const stage = task(source.sourceTaskId);
    const kind = field(stage,'task_kind');
    const content = parse(source.contentJson);
    if (kind === 'dreamer') {
      const candidate = candidateIdFromDreamerSeed(field(stage,'diagnostic_json'));
      if (!candidate) throw new Error('owner_brief_missing_candidate');
      candidates.add(candidate);
    }
    for (const ref of ownerBrief.collectArtifactEvidenceSourceRefs({ diagnosisContent: content, dreamerContent: content })) refs.add(ref);
    if (kind === 'scribe' && scribe === null) scribe = source.contentJson;
    if (kind === 'evaluator' && record(content) && record(content.evaluation) && evaluator === null) evaluator = source.contentJson;
    // Dreamer's authoritative input is the candidate-bound diagnosis in artifacts.
    // Its diagnostic router reference is not a required PI artifact.
    if (kind !== 'dreamer') queue.push(...source.lineageArtifactIds);
  }
  if (candidates.size > 1) throw new Error('owner_brief_ambiguous_source');
  const ids = candidates.size ? [...candidates] : self.derivedFromPainIds;
  const diagnoses = ids.map(candidate => field(db.prepare('SELECT a.content_json FROM principle_candidates c JOIN artifacts a ON a.artifact_id=c.artifact_id WHERE c.candidate_id=?').get(candidate),'content_json')).filter((x): x is string => !!x);
  if (candidates.size && !diagnoses.length) throw new Error('owner_brief_missing_diagnosis');
  if (diagnoses.length > 1) throw new Error('owner_brief_ambiguous_diagnosis');
  const diagnosis = parse(diagnoses[0] ?? null);
  if (record(diagnosis) && Object.hasOwn(diagnosis,'evidence') && (!Array.isArray(diagnosis.evidence) || diagnosis.evidence.some((e: unknown) => !field(e,'sourceRef')))) throw new Error('owner_brief_invalid_evidence');
  for (const ref of ownerBrief.collectArtifactEvidenceSourceRefs({diagnosisContent: diagnosis})) refs.add(ref);
  const evidenceSourceRefs = [...refs].sort();
  const authorize = () => ownerBrief.assertArtifactEvidenceAuthorized({stage:'owner_brief',taskId:approvalId,evidenceSourceRefs,port:createConsentLedgerSourceMaterialAuthorization(workspace)});
  authorize();
  const revoked = db.prepare("SELECT 1 FROM pi_artifacts p JOIN tasks t ON t.task_id=p.source_task_id WHERE t.task_kind='owner_brief' AND t.input_ref=? AND p.content_json=? LIMIT 1").get(approvalId,JSON.stringify({kind:'owner_brief',revoked:true}));
  if (revoked) throw new Error('owner_brief_revoked');
  const rows: BriefSubjectRows = {
    approvalId, principleId, artifactId:id, channel, subjectState:'pending',
    approvalArtifactContentJson: artifact.contentJson, scribeContentJson:scribe, evaluatorDecisionContentJson:evaluator,
    diagnosisSummary:field(diagnosis,'summary'), evidenceSourceRefs,
    // A worker cannot certify Console-only material gates. No positive recommendation without that proof.
    openMaterialGates: null,
    otherPrinciples:Object.values(tree).filter(p => p.id !== principleId && (pending.has(p.id) || p.status === 'active'))
      .map(p => ({id:p.id, ledgerStatus:p.status, hasPendingSubject:pending.has(p.id), statement:p.text})),
  };
  const prepared = ownerBrief.prepare(rows);
  return { ...prepared, rows, authorize, artifactDigest:computeArtifactDigest(artifact) };
}

export async function scanOwnerBriefs(workspace: string, manager: RuntimeStateManager) {
  if (!enabled(workspace)) return;
  const { connection } = manager;
  const db = connection.getDb();
  const failures: string[] = [];
  let created = 0;
  for (const row of db.prepare("SELECT approval_id FROM approvals WHERE status='pending' ORDER BY requested_at, approval_id").all()) {
    const id = field(row,'approval_id');
    if (!id) continue;
    try {
      const current = await snapshot(workspace,connection,id);
      if (!current) continue;
      const { taskId, rows } = current;
      await manager.withWriteTransaction(async () => {
        if (await manager.getTask(taskId)) return;
        await manager.createTask({ taskId, taskKind:'owner_brief', inputRef:id, status:'pending', attemptCount:0, maxAttempts:1,
          diagnosticJson:createPITaskDiagnosticJson({dependencyTaskIds:[],channel:rows.channel,timeoutMs:300000,
            inputArtifactRefs:[{artifactType:'approval_subject',ref:id}],outputArtifactRefs:[]}) });
        created++;
      });
      if (created >= 8) break;
    } catch (error) { failures.push(error instanceof PDRuntimeError ? error.category : 'subject_unavailable'); }
  }
  if (failures.length) throw new Error('owner_brief_scan_partial: ' + failures.length + ' (' + [...new Set(failures)].join(',') + ')');
}

export function briefReader(workspace: string, manager: RuntimeStateManager, taskId: string) {
  let active: Awaited<ReturnType<typeof snapshot>> = null;
  return {
    async read(id: string) {
      if (!enabled(workspace)) return null;
      active = await snapshot(workspace,manager.connection,id);
      // The task was created for one revision of the subject (taskId carries its
      // digest). If the subject changed while the task was queued, the brief would
      // be written under the old revision while resting on new material: refuse
      // before any model is asked. The scan seeds a task for the current revision.
      if (active && active.taskId !== taskId) throw new PDRuntimeError('input_invalid','owner_brief_subject_changed');
      return active?.taskId === taskId ? active.rows : null;
    },
    assertCurrent() {
      if (!active || !enabled(workspace)) throw new PDRuntimeError('input_invalid','owner_brief_disabled');
      active.authorize();
      const row: unknown = manager.connection.getDb().prepare("SELECT p.content_json FROM approvals a JOIN pi_artifacts p ON a.artifact_id=p.artifact_id WHERE a.approval_id=? AND a.artifact_id=? AND a.channel=? AND a.status='pending'").get(active.rows.approvalId,active.rows.artifactId,active.rows.channel);
      if (field(row,'content_json') !== active.rows.approvalArtifactContentJson) throw new PDRuntimeError('input_invalid','owner_brief_subject_changed');
    },
  };
}

type BriefProjection = ReturnType<ReturnType<typeof ownerBrief.prepare>['project']>;
export async function readOwnerBrief(workspace: string, id: string): Promise<{status:'off'|'unavailable'} | (BriefProjection & {artifactDigest: string})> {
  if (!enabled(workspace)) return { status:'off' };
  const connection = new SqliteConnection({workspaceDir:workspace, readonly:true, bootstrapIfMissing:false});
  try {
    const current = await snapshot(workspace,connection,id);
    if (!current) return { status:'unavailable' };
    const db = connection.getDb();
    const row: unknown = db.prepare("SELECT t.status,p.content_json FROM tasks t LEFT JOIN pi_artifacts p ON p.source_task_id=t.task_id AND p.artifact_kind='owner_brief' AND p.validation_status='validated' WHERE t.task_id=? AND t.input_ref=?").get(current.taskId,id);
    const status = field(row,'status');
    const old = !row && db.prepare("SELECT 1 FROM tasks WHERE task_kind='owner_brief' AND input_ref=? LIMIT 1").get(id);
    const state = status === 'succeeded' ? 'ready' : old ? 'stale' : status === 'failed' || status === 'cancelled' ? 'failed' : 'pending';
    current.authorize();
    return { ...current.project(parse(field(row,'content_json')),state), artifactDigest:current.artifactDigest };
  } finally { connection.close(); }
}
