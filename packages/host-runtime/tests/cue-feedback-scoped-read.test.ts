import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { assignCueIdentities } from '../src/cue-state.js';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { readActiveCueFeedbackStats, recordCueFeedback, applyCueVerdictToRecordedDetection, openClawBatchCueEvidenceRef, projectSettledVerdictsToCueFeedback, type CueVerdict } from '../src/cue-feedback.js';

let workspaceDir: string;
const domain = 'owner_correction';
const targetId = 'correction';
const now = '2026-12-27T00:00:00Z';
const dbPath = () => path.join(workspaceDir, '.state', 'trajectory.db');
const scope = () => ({ workspaceDir, domain, targetId });
function dbUse<T>(fn:(db:Database.Database)=>T): T {
  const db = new Database(dbPath());
  try { return fn(db); } finally { db.close(); }
}
function consent(host: 'openclaw' | 'codex' | 'workbuddy', decision: 'granted' | 'revoked' = 'granted') {
  recordConversationIngestionConsent(workspaceDir, host, {
    decision, decidedVia: 'owner_directive', disclosureVersion: 'fixture', evidenceRef: 'fixture',
  });
}
function ids(terms: string[]) {
  const result = assignCueIdentities({ ...scope(), terms });
  if (!result.ok) throw new Error(result.reason);
  return result.ids;
}
function record(detectionKey: string, hostKind: 'openclaw' | 'codex' | 'workbuddy', cueIds: readonly string[], verdict: CueVerdict) {
  return recordCueFeedback({
    workspaceDir, domain, target: { id: targetId, active: true },
    source: { kind: 'classifier', evidenceRef: 'source:' + detectionKey }, verdict,
    detection: { detectionKey, hostKind, recalled: cueIds.length > 0, storeRevision: 1, attribution: cueIds.map((cueId,i) => ({ cueId, start: i*4, end: i*4+3 })) },
  });
}
const read = (hostKind: 'openclaw' | 'codex' | 'workbuddy' = 'openclaw') => readActiveCueFeedbackStats({ ...scope(), hostKind });

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cue-scoped-'));
  fs.mkdirSync(path.dirname(dbPath()), { recursive: true });
  dbUse(applyTrajectorySchemaBase);
});
afterEach(() => { fs.rmSync(workspaceDir, { recursive: true, force: true }); });

describe('scoped read model', () => {
  it('isolates host, cue instance and target; retains exposure without per-cue blame', () => {
    consent('openclaw'); consent('codex'); consent('workbuddy');
    const oldId = ids(['same text'])['same text']!;
    record('old', 'openclaw', [oldId], 'positive');
    ids([]);
    const current = ids(['same text', 'second']);
    const newId = current['same text']!;
    const second = current.second!;
    expect(newId).not.toEqual(oldId);
    expect(record('first', 'openclaw', [newId], 'positive')).toMatchObject({ ok: true });
    expect(record('first', 'openclaw', [newId], 'positive')).toMatchObject({ ok: true, changed: false });
    record('second', 'openclaw', [newId], 'positive');
    record('multi', 'openclaw', [newId, second], 'negative');
    record('multi-repeat', 'openclaw', [newId, newId, second], 'negative');
    record('other-host', 'codex', [newId], 'negative');
    record('wb', 'workbuddy', [newId], 'negative');
    const result = read();
    expect(result).toMatchObject({ ok: true, counts: { tp: 3, fp: 2 }, activeCueIds: current, cues: {
      [newId]: { tp: 2, fp: 0, exposure: 4 }, [second]: { tp: 0, fp: 0, exposure: 2 },
    }});
    expect(result.ok && result.cues[oldId]).toBeUndefined();
    expect(read('codex')).toMatchObject({ ok: true, counts: { tp: 0, fp: 1 }, cues: { [newId]: { tp: 0, fp: 1, exposure: 1 } } });
    expect(read('workbuddy')).toMatchObject({ ok: true, counts: { tp: 0, fp: 1 } });
    expect(readActiveCueFeedbackStats({ ...scope(), hostKind: 'openclaw', targetId: 'other' })).toMatchObject({ ok: true, counts: { tp: 0, fp: 0 }, activeCueIds: {} });
    expect(dbUse(db => db.prepare('SELECT COUNT(*) n FROM governance_cue_state').get())).toEqual({ n: 3 });
    consent('openclaw', 'revoked');
    expect(read()).toMatchObject({ ok: false, reason: 'cue_feedback_source_unauthorized' });
    expect(read('codex')).toMatchObject({ ok: true, counts: { fp: 1 } });
  });
  it('missing tables and corrupted observations are unavailable, without initializing the database', () => {
    consent('openclaw');
    expect(read()).toMatchObject({ ok: false, reason: 'cue_feedback_stats_unavailable' });
    expect(dbUse(db=>db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'governance_cue_%'").all())).toEqual([]);
    const id = ids(['cue']).cue!;
    record('actual', 'openclaw', [id], 'positive');
    dbUse(db=>db.prepare("UPDATE governance_cue_feedback SET attribution_json = 'broken' WHERE detection_key = 'actual'").run());
    expect(read()).toMatchObject({ ok: false, reason: 'cue_feedback_stats_unavailable' });
    const invalidOffsets = JSON.stringify([{ cueId:id,start:4,end:1 }]);
    dbUse(db=>db.prepare("UPDATE governance_cue_feedback SET attribution_json = ? WHERE detection_key = 'actual'").run(invalidOffsets));
    expect(read()).toMatchObject({ ok: false, reason: 'cue_feedback_stats_unavailable' });
  });
  it('rechecks authorization after opening and after read, including injected deterministic revocation', () => {
    consent('openclaw');
    const id = ids(['cue']).cue!;
    record('actual', 'openclaw', [id], 'positive');
    let checks = 0;
    const result = readActiveCueFeedbackStats({ ...scope(), hostKind:'openclaw', sourceMaterialAuthorization: {
      isHostSourceMaterialAuthorized: () => ++checks < 3 ? { authorized: true } : { authorized: false, reason:'consent_revoked' },
    } });
    expect(result).toMatchObject({ ok: false, reason: 'cue_feedback_source_unauthorized' });
    expect(checks).toBe(3);
  });
});

describe('canonical batch recovery', () => {
  it('collapses only an attested alias, is idempotent, keeps independent conflicts and Owner precedence', () => {
    const key = 'openclaw|s1|user_turn:1';
    const id = ids(['cue']).cue!;
    record(key, 'openclaw', [id], 'unknown');
    const apply = (evidenceRef:string, verdict:CueVerdict, kind: 'classifier' | 'owner_semantic' = 'classifier') =>
      applyCueVerdictToRecordedDetection({ ...scope(), detectionKey:key, source:{ kind,evidenceRef }, verdict });
    const canonical = openClawBatchCueEvidenceRef(key);
    const alias = 'openclaw-batch:occ-1';
    expect(apply(alias, 'negative')).toMatchObject({ ok:true, outcome:'fp' });
    // No matching durable queue row: do not guess based on an occurrence string.
    expect(apply(canonical, 'positive')).toMatchObject({ ok:true, outcome:'excluded' });
    dbUse(db=>db.prepare(`INSERT INTO signal_confirmations (id,session_id,user_turn_rowid,occurrence_id,excerpt,terms_json,suggested_type,status,created_at,resolved_at)
        VALUES ('q','s1',1,'occ-1','fixture','[]','correction','confirmed',?,?)`).run(now,now));
    expect(projectSettledVerdictsToCueFeedback(scope())).toEqual({ ok:true, projected:1 });
    expect(projectSettledVerdictsToCueFeedback(scope())).toEqual({ ok:true, projected:0 });
    expect(apply(canonical, 'positive')).toMatchObject({ changed:false, outcome:'tp' });
    expect(apply(canonical, 'negative')).toMatchObject({ changed:true, outcome:'fp' });
    expect(apply('independent-review:1','positive')).toMatchObject({ outcome:'excluded' });
    expect(apply('owner:1','positive','owner_semantic')).toMatchObject({ outcome:'tp' });
    expect(apply(canonical, 'negative')).toMatchObject({ changed:false, outcome:'tp' });
    const sources = dbUse(db => db.prepare('SELECT classifier_sources_json FROM governance_cue_feedback WHERE detection_key = ?').get(key)) as {classifier_sources_json:string};
    expect(JSON.parse(sources.classifier_sources_json)).toEqual({ ['source:'+key]: 'unknown', [canonical]:'negative', 'independent-review:1':'positive' });
  });
});
