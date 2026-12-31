import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase } from '../trajectory-schema.js';
import {
  markTurnCloseObserved,
  recordObservationOpportunity,
} from '../forward-evidence-public.js';
import { closeObservationOpportunity, linkPainToOpportunity } from '../forward-evidence.js';
import * as publicForwardEvidence from '../forward-evidence-public.js';
import {
  formatForwardObservationAuthorizationWithCloseRules,
} from '../forward-observation-scope.js';
import * as publicForwardObservationScope from '../forward-observation-scope-public.js';
import {
  boundInvocationInputPayload,
  MAX_FULL_INPUT_PAYLOAD_ATTEMPTS,
  MAX_RUN_INPUT_PAYLOAD_BYTES,
} from '../runner/base-peer-runner.js';
import { buildDiagnosticJson } from '../pain-signal-ingress-helpers.js';
import { DiagRootCauseRunner } from '../internalization/diag-rootcause-runner.js';
import { SqliteContextAssembler } from '../store/context/sqlite-context-assembler.js';
import type { TaskRecord } from '../task-status.js';
import type { TaskStore } from '../store/task/task-store.js';
import type { HistoryQuery } from '../store/history/history-query.js';
import type { RunStore } from '../store/run/run-store.js';
import type { TrajectoryTurnReader } from '../store/context/trajectory-turn-reader.js';

const forwardFixtureNonce = process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE ?? 'pri1333-v02-fixture-nonce-012345';
process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE = forwardFixtureNonce;

function createMemoryDb(): Database.Database {
  const database = new Database(':memory:');
  applyTrajectorySchemaBase(database);
  return database;
}

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-forward-v02-contract-'));
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  return dir;
}

function getOpportunityRow(database: Database.Database, opportunityId: string): Record<string, unknown> {
  return database.prepare('SELECT * FROM observation_opportunities WHERE opportunity_id = ?').get(opportunityId) as Record<string, unknown>;
}

describe('forward evidence v0.2 contracts (S1)', () => {
  it('keeps internal-only lifecycle helpers off the frozen public barrels', () => {
    expect(publicForwardEvidence).not.toHaveProperty('linkPainToOpportunity');
    expect(publicForwardEvidence).not.toHaveProperty('closeObservationOpportunity');
    expect(publicForwardObservationScope).not.toHaveProperty('forwardObservationCloseRuleApproved');
  });

  it('TC-02: fails closed on missing, empty, or cross-session/cross-host canonical_pain_id and links exact same-host/session match', () => {
    const database = createMemoryDb();
    try {
      const identity = {
        hostKind: 'openclaw',
        sessionId: 'sess-alpha',
        turnId: 'turn-1',
        toolCallId: 'call-1',
        openClawPre: {
          sessionId: 'sess-alpha',
          runId: 'turn-1',
          toolCallId: 'call-1',
        },
      };
      const opp = recordObservationOpportunity(database, {
        ...identity,
        toolName: 'Read',
        params: { file_path: 'a.ts' },
        preReceivedAt: '2026-01-01T00:00:00.000Z',
      });

      database.prepare(
        `INSERT INTO pain_events (session_id, host_kind, source, score, reason, canonical_pain_id, created_at)
         VALUES (?, ?, 'user_correction', 80, 'test', ?, '2026-01-01T00:00:02.000Z')`,
      ).run('sess-other', 'openclaw', 'pain-cross-session');
      database.prepare(
        `INSERT INTO pain_events (session_id, host_kind, source, score, reason, canonical_pain_id, created_at)
         VALUES (?, ?, 'user_correction', 80, 'test', ?, '2026-01-01T00:00:03.000Z')`,
      ).run('sess-alpha', 'codex', 'pain-cross-host');
      database.prepare(
        `INSERT INTO pain_events (session_id, host_kind, source, score, reason, canonical_pain_id, created_at)
         VALUES (?, ?, 'user_correction', 90, 'exact match', ?, '2026-01-01T00:00:04.000Z')`,
      ).run('sess-alpha', 'openclaw', 'pain-exact-match');

      expect(linkPainToOpportunity(database, { ...identity, painReference: '' })).toEqual({ status: 'not_linkable' });
      expect(linkPainToOpportunity(database, { ...identity, painReference: '   ' })).toEqual({ status: 'not_linkable' });
      expect(linkPainToOpportunity(database, { ...identity, painReference: 'pain-does-not-exist' })).toEqual({ status: 'not_linkable' });
      expect(linkPainToOpportunity(database, { ...identity, painReference: 'pain-cross-session' })).toEqual({ status: 'not_linkable' });
      expect(linkPainToOpportunity(database, { ...identity, painReference: 'pain-cross-host' })).toEqual({ status: 'not_linkable' });

      expect(getOpportunityRow(database, opp.opportunityId).pain_state).not.toBe('pain_linked_exact');

      expect(linkPainToOpportunity(database, {
        ...identity,
        painReference: 'pain-exact-match',
        linkedAt: '2026-01-01T00:00:05.000Z',
      })).toEqual({ status: 'linked' });

      const updated = getOpportunityRow(database, opp.opportunityId);
      expect(updated.pain_state).toBe('pain_linked_exact');
      expect(updated.pain_reference).toBe('pain-exact-match');
      expect(updated.behavior_classification).toBe('PAIN_CANDIDATE');
    } finally {
      database.close();
    }
  });

  it('TC-03: treats openclaw_stop_candidate as non-exact candidate close and never emits NON_PAIN_CONFIRMED', () => {
    const database = createMemoryDb();
    const workspaceWithRule = createTempWorkspace();
    try {
      fs.writeFileSync(
        path.join(workspaceWithRule, '.state', 'forward-observation-authorization.json'),
        formatForwardObservationAuthorizationWithCloseRules({
          workspaceDir: workspaceWithRule,
          nonce: forwardFixtureNonce,
          expiresAt: '2099-01-01T00:00:00.000Z',
          closeRules: [
            {
              ruleId: 'openclaw-stop-candidate-v1',
              closeEvidenceKinds: ['openclaw_stop_candidate'],
              painSettlement: 'close_boundary',
            },
          ],
        }),
      );

      const identity = {
        hostKind: 'openclaw',
        sessionId: 'sess-oc-1',
        turnId: 'turn-1',
        toolCallId: 'call-1',
        openClawPre: {
          sessionId: 'sess-oc-1',
          runId: 'turn-1',
          toolCallId: 'call-1',
        },
      };
      const opp = recordObservationOpportunity(database, {
        ...identity,
        toolName: 'Bash',
        params: { command: 'echo ok' },
        preReceivedAt: '2026-01-01T00:00:00.000Z',
      });
      const observed = markTurnCloseObserved(database, {
        hostKind: 'openclaw',
        sessionId: 'sess-oc-1',
        turnId: 'turn-1',
        closeEvidenceKind: 'openclaw_stop_candidate',
        observedAt: '2026-01-01T00:00:02.000Z',
      });
      expect(observed.observed).toBe(1);
      expect(getOpportunityRow(database, opp.opportunityId).close_state).toBe('INDETERMINATE');
      expect(getOpportunityRow(database, opp.opportunityId).close_evidence_kind).toBe('openclaw_stop_candidate');

      const closeResult = closeObservationOpportunity(database, {
        ...identity,
        closeEvidenceKind: 'openclaw_stop_candidate',
        closedAt: '2026-01-01T00:00:03.000Z',
        workspaceDir: workspaceWithRule,
        closeRuleId: 'openclaw-stop-candidate-v1',
      });
      expect(closeResult.status).toBe('indeterminate');
      const row = getOpportunityRow(database, opp.opportunityId);
      expect(row.close_state).toBe('INDETERMINATE');
      expect(row.close_reason).toBe('candidate_close_not_reliable');
      expect(row.behavior_classification).toBe('UNEVALUATED');
      expect(row.behavior_classification).not.toBe('NON_PAIN_CONFIRMED');
    } finally {
      database.close();
      fs.rmSync(workspaceWithRule, { recursive: true, force: true });
    }
  });

  it('TC-03: bounds invocation input payload (>256 KiB and intermediate retries) with requestDigest while preserving first 3 and final attempts', () => {
    const smallPayload = JSON.stringify({
      orderedEvidenceIds: ['ev-1', 'ev-2'],
      triggerBoundaryAnchor: { sessionId: 's1', maxTurnIndex: 2 },
      prompt: 'normal bounded payload',
    });
    const smallDigest = `sha256:${createHash('sha256').update(smallPayload, 'utf8').digest('hex')}`;

    // First 3 attempts preserve full payload verbatim.
    for (let attempt = 1; attempt <= MAX_FULL_INPUT_PAYLOAD_ATTEMPTS; attempt += 1) {
      expect(boundInvocationInputPayload(smallPayload, attempt, 5)).toBe(smallPayload);
    }

    // Intermediate retry (attempt 4 of 5) degrades with digest & metadata.
    const intermediate = JSON.parse(boundInvocationInputPayload(smallPayload, 4, 5)) as Record<string, unknown>;
    expect(intermediate).toMatchObject({
      schemaVersion: 'pd-run-input-degraded.v1',
      degraded: true,
      reason: 'intermediate_retry_body_omitted',
      attemptNumber: 4,
      degradedRawPayloadDigest: smallDigest,
      orderedEvidenceIds: ['ev-1', 'ev-2'],
      triggerBoundaryAnchor: { sessionId: 's1', maxTurnIndex: 2 },
    });

    // Final attempt (attempt 5 of 5) preserves full payload verbatim.
    expect(boundInvocationInputPayload(smallPayload, 5, 5)).toBe(smallPayload);

    // Oversized payload (>256 KiB) always degrades even on attempt 1.
    const oversizedPayload = JSON.stringify({
      orderedEvidenceIds: ['ev-big'],
      requestDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      blob: 'x'.repeat(MAX_RUN_INPUT_PAYLOAD_BYTES + 1024),
    });
    const oversizedDigest = `sha256:${createHash('sha256').update(oversizedPayload, 'utf8').digest('hex')}`;
    const degradedOversized = JSON.parse(boundInvocationInputPayload(oversizedPayload, 1, 5)) as Record<string, unknown>;
    expect(degradedOversized).toMatchObject({
      schemaVersion: 'pd-run-input-degraded.v1',
      degraded: true,
      reason: 'input_payload_exceeds_256kib',
      attemptNumber: 1,
      maxBytes: MAX_RUN_INPUT_PAYLOAD_BYTES,
      degradedRawPayloadDigest: oversizedDigest,
      requestDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      orderedEvidenceIds: ['ev-big'],
    });
  });

  it('S1: buildDiagnosticJson persists trigger_boundary_anchor (with maxTurnIndex) and localCliReceipt', () => {
    const raw = buildDiagnosticJson(
      {
        painId: 'pain-anchor-1',
        painType: 'user_frustration',
        source: 'user_correction',
        reason: 'anchor persistence test',
        sessionId: 'sess-anchor-1',
        triggerBoundaryAt: '2026-01-01T00:05:00.000Z',
        triggerBoundaryMaxTurnIndex: 7,
      },
      '/tmp/ws-anchor',
      { receiptId: 'cli-1', emittedAt: '2026-01-01T00:05:00.000Z' } as never,
    );
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.trigger_boundary_anchor).toEqual({
      sessionId: 'sess-anchor-1',
      triggeredAt: '2026-01-01T00:05:00.000Z',
      maxTurnIndex: 7,
    });
    expect(parsed.localCliReceipt).toEqual({ receiptId: 'cli-1', emittedAt: '2026-01-01T00:05:00.000Z' });
  });

  it('S1: DiagRootCauseRunner.getInvocationInputPayload records truthful agentId, triggerBoundaryAnchor, and null unknown versions', () => {
    const runner = new DiagRootCauseRunner(
      {
        stateManager: {} as never,
        runtimeAdapter: {} as never,
        eventEmitter: { emitTelemetry: () => undefined },
        artifactStore: {} as never,
        validator: {} as never,
        contextAssembler: {} as never,
      },
      { owner: 'test', runtimeKind: 'pi-ai', agentId: 'main' },
    );
    const anchor = { sessionId: 'sess-anchor-1', triggeredAt: '2026-01-01T00:05:00.000Z', maxTurnIndex: 7 };
    const ctx = {
      contextHash: 'h1',
      contextRefs: ['ref-1'],
      painPayload: {
        sourceRefs: ['ref-1', 'ref-2'],
        ambiguityNotes: ['trigger_boundary_excluded:2 turns'],
        triggerBoundaryAnchor: anchor,
        diagnosisTarget: { triggerBoundaryAnchor: anchor },
      },
    };
    const message = JSON.stringify({ sourceRefs: ['ref-1', 'ref-2'], prompt: 'diagnose' });
    (runner as unknown as { invocations: WeakMap<object, unknown> }).invocations.set(ctx, { message, payload: ctx.painPayload, truncationWarnings: [] });
    const payloadStr = (runner as unknown as { getInvocationInputPayload(c: unknown): string | undefined }).getInvocationInputPayload(ctx);
    expect(payloadStr).toBeDefined();
    if (!payloadStr) throw new Error('invocation payload missing');
    const parsed = JSON.parse(payloadStr) as Record<string, unknown>;
    expect(parsed.orderedEvidenceIds).toEqual(['ref-1', 'ref-2']);
    expect(parsed.exclusionReasons).toEqual(['trigger_boundary_excluded:2 turns']);
    expect(parsed.agentId).toBe('main');
    expect(parsed.modelVersion).toBeNull();
    expect(parsed.templateVersion).toBeNull();
    expect(parsed.triggerBoundaryAnchor).toEqual(anchor);
    expect(parsed.requestDigest).toBe(`sha256:${createHash('sha256').update(message, 'utf8').digest('hex')}`);
  });

  it('TC-01: SqliteContextAssembler excludes trajectory turns past diagnosticJson.trigger_boundary_anchor and records trigger_boundary_excluded note', async () => {
    const task: TaskRecord = {
      taskId: 'diag-task-tc01',
      taskKind: 'diagnostician',
      state: 'leased',
      attemptCount: 1,
      maxAttempts: 3,
      createdAt: '2026-01-01T00:10:00.000Z',
      updatedAt: '2026-01-01T00:10:00.000Z',
      diagnosticJson: JSON.stringify({
        sourcePainId: 'pain-tc01',
        source: 'user_correction',
        reasonSummary: 'boundary isolation test',
        sessionIdHint: 'sess-tc01',
        hostKind: 'openclaw',
        workspaceDir: '/tmp/ws-tc01',
        trigger_boundary_anchor: {
          sessionId: 'sess-tc01',
          triggeredAt: '2026-01-01T00:05:00.000Z',
          maxTurnIndex: 1,
        },
      }),
    } as unknown as TaskRecord;

    const taskStore = {
      workspaceDir: '/tmp/ws-tc01',
      async getTask(id: string) { return id === task.taskId ? task : undefined; },
    } as unknown as TaskStore;

    const historyQuery = {
      async query() { return { entries: [], truncated: false }; },
    } as unknown as HistoryQuery;

    const runStore = {
      async listRunsByTask() { return []; },
    } as unknown as RunStore;

    const trajectoryTurnReader = {
      listUserTurnsForSession() {
        return [
          {
            id: 1,
            sessionId: 'sess-tc01',
            turnIndex: 0,
            rawExcerpt: 'before-anchor-user-0',
            createdAt: '2026-01-01T00:01:00.000Z',
          },
          {
            id: 2,
            sessionId: 'sess-tc01',
            turnIndex: 1,
            rawExcerpt: 'at-anchor-user-1',
            createdAt: '2026-01-01T00:04:00.000Z',
          },
          {
            id: 3,
            sessionId: 'sess-tc01',
            turnIndex: 2,
            rawExcerpt: 'after-max-turn-user-2',
            createdAt: '2026-01-01T00:04:30.000Z',
          },
          {
            id: 4,
            sessionId: 'sess-tc01',
            turnIndex: 1,
            rawExcerpt: 'after-triggered-at-user',
            createdAt: '2026-01-01T00:06:00.000Z',
          },
        ];
      },
      listAssistantTurns() {
        return [
          {
            id: 10,
            sessionId: 'sess-tc01',
            runId: 'r1',
            provider: 'test',
            model: 'test',
            sanitizedText: 'before-anchor-assistant',
            createdAt: '2026-01-01T00:02:00.000Z',
          },
          {
            id: 11,
            sessionId: 'sess-tc01',
            runId: 'r2',
            provider: 'test',
            model: 'test',
            sanitizedText: 'after-triggered-at-assistant',
            createdAt: '2026-01-01T00:07:00.000Z',
          },
        ];
      },
    } as unknown as TrajectoryTurnReader;

    const assembler = new SqliteContextAssembler(taskStore, historyQuery, runStore, {
      trajectoryTurnReader,
      sourceMaterialAuthorization: {
        isHostSourceMaterialAuthorized() { return { authorized: true, reason: 'test' }; },
      },
    });

    const payload = await assembler.assemble(task.taskId);
    const texts = payload.conversationWindow.map((entry) => entry.text);

    expect(texts).toContain('before-anchor-user-0');
    expect(texts).toContain('at-anchor-user-1');
    expect(texts).toContain('before-anchor-assistant');
    expect(texts).not.toContain('after-max-turn-user-2');
    expect(texts).not.toContain('after-triggered-at-user');
    expect(texts).not.toContain('after-triggered-at-assistant');

    expect(payload.triggerBoundaryAnchor).toEqual({ sessionId: 'sess-tc01', triggeredAt: '2026-01-01T00:05:00.000Z', maxTurnIndex: 1 });
    expect(payload.ambiguityNotes?.some((note) => note.startsWith('trigger_boundary_excluded:'))).toBe(true);
    expect(payload.ambiguityNotes?.some((note) => note.includes('trigger_boundary_excluded:3'))).toBe(true);
  });
});
