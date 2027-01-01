import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SqliteConnection,
  SqliteInterventionEvidenceStore,
} from '@principles/core/runtime';
import { validateDiagnosticianAssociations } from '../../principles-core/src/runtime/diagnostician-association-validation.js';
import { openCoreSqliteDatabase, safeCloseCoreSqliteDatabase } from '@principles/core/runtime/sqlite-open';
import { assembleFacts } from '../src/fact-assembler.js';
import { recognizeCodeModeWriteCalls } from '../src/turn-end-code-mode-write-recognizer.js';
import { readPluginCorrection } from '../src/plugin-trajectory-turn-store.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SPEC-PD-EVIDENCE-RECOVERY-001 Batches B/C/D regressions', () => {
  it('B.3 (V07): splits principle_id_invalid, principle_not_in_context, and principle_not_in_violated_principles', () => {
    const validUuid = '11111111-1111-4111-8111-111111111111';
    const otherUuid = '22222222-2222-4222-8222-222222222222';
    const baseOutput = {
      valid: true,
      diagnosisId: 'diag-test-1',
      summary: 'test diagnosis summary',
      rootCause: 'Design: test root cause',
      confidence: 0.9,
      schemaVersion: 'diagnostician-output-v2' as const,
      evidence: [{ sourceRef: 'owner_correction', note: 'correction' }],
      violatedPrinciples: [],
      recommendations: [
        {
          kind: 'rule',
          recommendationRef: 'r1',
          description: 'rule 1',
          triggerPattern: 'when x',
          action: 'do y',
          principleAssociation: {
            status: 'linked',
            relation: 'implements',
            rationale: 'test rationale',
            target: { type: 'canonical_principle', principleId: validUuid },
            evidenceRefs: ['owner_correction'],
          },
        },
        {
          kind: 'rule',
          recommendationRef: 'r2',
          description: 'rule 2',
          triggerPattern: 'when x',
          action: 'do y',
          principleAssociation: {
            status: 'linked',
            relation: 'implements',
            rationale: 'test rationale',
            target: { type: 'canonical_principle', principleId: otherUuid },
            evidenceRefs: ['owner_correction'],
          },
        },
        {
          kind: 'rule',
          recommendationRef: 'r3',
          description: 'rule 3',
          triggerPattern: 'when x',
          action: 'do y',
          principleAssociation: {
            status: 'linked',
            relation: 'implements',
            rationale: 'test rationale',
            target: { type: 'canonical_principle', principleId: 'not-a-uuid' },
            evidenceRefs: ['owner_correction'],
          },
        },
      ],
    };
    const res = validateDiagnosticianAssociations(baseOutput, {
      principleIds: [validUuid],
      evidenceRefs: ['owner_correction'],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.checks.find((c) => c.recommendationRef === 'r1')?.reason).toBe('principle_not_in_violated_principles');
    expect(res.checks.find((c) => c.recommendationRef === 'r2')?.reason).toBe('principle_not_in_context');
    expect(res.checks.find((c) => c.recommendationRef === 'r3')?.reason).toBe('principle_id_invalid');
  });

  it('D.1 (V11): distinguishes not_applicable_action_kind from host_did_not_provide on non-execute calls', () => {
    const out = assembleFacts({
      needed: new Set(['action.commandClasses']),
      current: {
        toolName: 'write',
        kind: 'write',
        normalizedPath: 'src/a.ts',
        commandParams: {},
      },
      history: [],
      sessionWriteTargets: { status: 'available', value: [] },
    } as unknown as Parameters<typeof assembleFacts>[0]);
    expect(out['action.commandClasses']).toMatchObject({
      unknown: true,
      reason: 'not_applicable_action_kind',
    });
  });

  it('D.1 (V11): recognizeCodeModeWriteCalls parses ES module syntax without false parse_failed', () => {
    const esm = 'import fs from "node:fs"; export const ok = true;';
    expect(recognizeCodeModeWriteCalls(esm)).toEqual({ status: 'complete', writes: [] });
  });

  it('B.1 (V01/V04): readPluginCorrection recovers exact run tool_calls and excludes post-correction calls', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ev-corr-'));
    dirs.push(workspaceDir);
    const trajPath = resolveTrajectoryDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(trajPath), { recursive: true });
    const db = openCoreSqliteDatabase(trajPath, { readonly: false, fileMustExist: false });
    try {
      db.exec(`
        CREATE TABLE user_turns (id INTEGER PRIMARY KEY, session_id TEXT, turn_index INTEGER, references_assistant_turn_id INTEGER, created_at TEXT, raw_text TEXT, raw_excerpt TEXT, correction_detected INTEGER);
        CREATE TABLE assistant_turns (id INTEGER PRIMARY KEY, session_id TEXT, run_id TEXT, created_at TEXT, sanitized_text TEXT);
        CREATE TABLE tool_calls (id INTEGER PRIMARY KEY, host_kind TEXT, session_id TEXT, turn_id TEXT, tool_name TEXT, tool_use_id TEXT, outcome TEXT, error_message TEXT, params_json TEXT, created_at TEXT);
        CREATE TABLE observation_opportunities (id INTEGER PRIMARY KEY, tool_call_rowid INTEGER, correlation_status TEXT, conflict_count INTEGER, invalid_reason TEXT);
      `);
      db.prepare(`INSERT INTO assistant_turns VALUES (10, 's1', 'run-1', '2027-01-01T00:01:00.000Z', 'reply text')`).run();
      db.prepare(`INSERT INTO user_turns VALUES (20, 's1', 2, 10, '2027-01-01T00:02:00.000Z', 'wrong', 'wrong', 1)`).run();
      db.prepare(`INSERT INTO tool_calls VALUES (101, 'openclaw', 's1', 'run-1', 'exec', 'tu-1', 'success', NULL, '{}', '2027-01-01T00:00:30.000Z')`).run();
      // Post-correction tool call must be excluded
      db.prepare(`INSERT INTO tool_calls VALUES (102, 'openclaw', 's1', 'run-1', 'exec', 'tu-2', 'success', NULL, '{}', '2027-01-01T00:03:00.000Z')`).run();
      // Different run in same session must be excluded
      db.prepare(`INSERT INTO tool_calls VALUES (103, 'openclaw', 's1', 'run-other', 'exec', 'tu-3', 'success', NULL, '{}', '2027-01-01T00:00:40.000Z')`).run();
    } finally {
      safeCloseCoreSqliteDatabase(db);
    }

    const res = readPluginCorrection(workspaceDir, {
      sessionId: 's1',
      turnIndex: 2,
      replyId: 10,
      openclawSourceAuthorized: true,
    });
    expect(res.assistantTurns[0]?.runId).toBe('run-1');
    expect(res.turnToolCalls?.map((c) => c.id)).toEqual([101]);
    expect(res.governedHostSourceRef).toBe('plugin_trajectory:openclaw|s1|assistant-turn-row:10|assistant');

    // Without consent, governed host ref MUST NOT be emitted.
    const unauthorized = readPluginCorrection(workspaceDir, {
      sessionId: 's1',
      turnIndex: 2,
      replyId: 10,
      openclawSourceAuthorized: false,
    });
    expect(unauthorized.governedHostSourceRef).toBeUndefined();
    expect(unauthorized.sourceProvenanceReason).toBe('source_provenance_unavailable');
  });

  it('D.3 (V13): SqliteInterventionEvidenceStore accepts workbuddy nativeRefs without crashing', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ev-wb-'));
    dirs.push(workspaceDir);
    const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
    try {
      const store = new SqliteInterventionEvidenceStore(conn);
      const now = '2027-01-01T00:00:00.000Z';
      const batch = store.appendObservationBatch({
        scopeId: 'ws-test',
        recordedAt: now,
        capabilityDeclarations: [],
        records: [
          {
            evidenceId: 'ev-wb-1',
            evidenceScopeId: 'ws-test',
            observationKey: 'obs-wb-1',
            recordDigest: 'a'.repeat(64),
            kind: 'delivery',
            sourceKind: 'workbuddy_pd_hook_event_log',
            sourceLocator: 'workbuddy-pd-hook-event-log:wb-s1',
            sourceAuthority: 'host_hook',
            recordedAt: now,
            occurredAt: now,
            retentionExpiresAt: '2027-02-01T00:00:00.000Z',
            principleId: 'p-1',
            activationId: 'act-1',
            nativeRefs: { hostKind: 'workbuddy', sessionId: 'wb-s1' },
            payload: { outcome: 'attempted', confirmation: 'submitted', targetKind: 'agent_context' },
          },
        ],
      } as unknown as Parameters<SqliteInterventionEvidenceStore['appendObservationBatch']>[0]);
      expect(batch.insertedCount).toBe(1);
      const read = store.readAuditRelations({ type: 'principle', principleId: 'p-1' });
      expect(read.available).toBe(true);
      if (!read.available) return;
      const deliveries = read.relations.deliveries;
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]?.nativeRefs.hostKind).toBe('workbuddy');
    } finally {
      conn.close();
    }
  });
});
