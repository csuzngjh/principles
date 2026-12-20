import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { ingestGovernanceObservations } from '../src/governance-observation-store.js';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { hydrateStage2ContextForCandidate, hydrateStage2ContextWithStatus } from '../src/stage2-context-hydrator.js';

const tempDirs: string[] = [];

const FIXED_NOW = new Date('2026-12-02T10:01:00.000Z');

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-stage2-hydrator-'));
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  new Database(resolveTrajectoryDbPath(dir)).close();
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('hydrateStage2ContextForCandidate (SPEC-PD-PAIN-DETECTION-UPGRADE-001 R1-2)', () => {
  it('returns priorAssistantTurnCount=null when host consent is missing (fail-closed)', () => {
    const ws = makeWorkspace();
    const ctx = hydrateStage2ContextForCandidate({
      workspaceDir: ws,
      candidate: {
        logicalObservationKey: 'wb|r1|u1',
        hostKind: 'workbuddy',
        rolloutIdentity: 'r1',
        rootSessionId: 's1',
        hostTurnId: 't1',
      },
    });
    expect(ctx.priorAssistantTurnCount).toBeNull();
    expect(ctx.recentAssistantTurns).toEqual([]);
  });

  it('hydrates prior assistant_turn and tool_call observations strictly before anchor source_order', () => {
    const ws = makeWorkspace();
    const consent = recordConversationIngestionConsent(ws, 'workbuddy', {
      decision: 'granted',
      decidedVia: 'pd_console',
      disclosureVersion: 'wb-v1-2026-12-02',
    });
    expect(consent.ok).toBe(true);

    const ingested = ingestGovernanceObservations({
      workspaceDir: ws,
      now: FIXED_NOW,
      hostKind: 'workbuddy',
      rolloutIdentity: 'rollout-1',
      rootSessionId: 'sess-1',
      observations: [
        {
          hostKind: 'workbuddy',
          rolloutIdentity: 'rollout-1',
          rootSessionId: 'sess-1',
          hostTurnId: 'turn-1',
          kind: 'assistant_turn',
          logicalObservationKey: 'wb|rollout-1|a1',
          recordByteStart: 100,
          visibleText: 'I edited config.yaml without asking first.',
          source: 'transcript',
          completeness: 'complete',
          observedAt: '2026-12-02T10:00:00.000Z',
        },
        {
          hostKind: 'workbuddy',
          rolloutIdentity: 'rollout-1',
          rootSessionId: 'sess-1',
          hostTurnId: 'turn-1',
          kind: 'tool_call',
          logicalObservationKey: 'wb|rollout-1|tc1',
          recordByteStart: 200,
          toolFacts: { toolName: 'edit_file', outcome: 'success' },
          source: 'transcript',
          completeness: 'complete',
          observedAt: '2026-12-02T10:00:01.000Z',
        },
        {
          hostKind: 'workbuddy',
          rolloutIdentity: 'rollout-1',
          rootSessionId: 'sess-1',
          hostTurnId: 'turn-2',
          kind: 'user_turn',
          logicalObservationKey: 'wb|rollout-1|u2',
          recordByteStart: 300,
          visibleText: '不要擅自改这个文件',
          source: 'transcript',
          completeness: 'complete',
          observedAt: '2026-12-02T10:00:05.000Z',
        },
        {
          hostKind: 'workbuddy',
          rolloutIdentity: 'rollout-1',
          rootSessionId: 'sess-1',
          hostTurnId: 'turn-2',
          kind: 'assistant_turn',
          logicalObservationKey: 'wb|rollout-1|a2',
          recordByteStart: 400,
          visibleText: 'Later assistant turn after the candidate must be excluded.',
          source: 'transcript',
          completeness: 'complete',
          observedAt: '2026-12-02T10:00:10.000Z',
        },
      ],
    });
    expect(ingested.ok).toBe(true);

    const ctx = hydrateStage2ContextForCandidate({
      workspaceDir: ws,
      candidate: {
        logicalObservationKey: 'wb|rollout-1|u2',
        hostKind: 'workbuddy',
        rolloutIdentity: 'rollout-1',
        rootSessionId: 'sess-1',
        hostTurnId: 'turn-2',
      },
    });
    expect(ctx.priorAssistantTurnCount).toBe(1);
    expect(ctx.recentAssistantTurns).toHaveLength(2);
    expect(ctx.recentAssistantTurns[0]?.summary).toContain('I edited config.yaml');
    expect(ctx.recentAssistantTurns[1]?.summary).toContain('[tool:edit_file]');
  });

  it('returns priorAssistantTurnCount=null on mixed source_order instead of fabricating 0', () => {
    const ws = makeWorkspace();
    recordConversationIngestionConsent(ws, 'workbuddy', {
      decision: 'granted',
      decidedVia: 'pd_console',
      disclosureVersion: 'wb-v1-2026-12-02',
    });

    ingestGovernanceObservations({
      workspaceDir: ws,
      now: FIXED_NOW,
      hostKind: 'workbuddy',
      rolloutIdentity: 'rollout-mixed',
      rootSessionId: 'sess-mixed',
      observations: [
        {
          hostKind: 'workbuddy',
          rolloutIdentity: 'rollout-mixed',
          rootSessionId: 'sess-mixed',
          hostTurnId: 'turn-1',
          kind: 'assistant_turn',
          logicalObservationKey: 'wb|rollout-mixed|a1',
          recordByteStart: 100,
          visibleText: 'Prior assistant turn',
          source: 'transcript',
          completeness: 'complete',
          observedAt: '2026-12-02T10:00:00.000Z',
        },
        {
          hostKind: 'workbuddy',
          rolloutIdentity: 'rollout-mixed',
          rootSessionId: 'sess-mixed',
          hostTurnId: 'turn-2',
          kind: 'user_turn',
          logicalObservationKey: 'wb|rollout-mixed|u2',
          recordByteStart: 200,
          visibleText: '不要这样做',
          source: 'transcript',
          completeness: 'complete',
          observedAt: '2026-12-02T10:00:05.000Z',
        },
      ],
    });

    // Simulate a live-hook assistant row with NULL source_order in the same rollout.
    const db = new Database(resolveTrajectoryDbPath(ws));
    db.prepare("UPDATE governance_observations SET source_order = NULL WHERE logical_key = 'wb|rollout-mixed|a1'").run();
    db.close();

    const ctx = hydrateStage2ContextForCandidate({
      workspaceDir: ws,
      candidate: {
        logicalObservationKey: 'wb|rollout-mixed|u2',
        hostKind: 'workbuddy',
        rolloutIdentity: 'rollout-mixed',
        rootSessionId: 'sess-mixed',
        hostTurnId: 'turn-2',
      },
    });
    expect(ctx.priorAssistantTurnCount).toBeNull();
    expect(ctx.recentAssistantTurns).toEqual([]);
  });

  it('distinguishes retryable ordering waits from non-retryable missing/anonymous context', () => {
    const ws = makeWorkspace();
    const candidate = {
      logicalObservationKey: 'wb|rollout-x|u2',
      hostKind: 'workbuddy' as const,
      rolloutIdentity: 'rollout-x',
      rootSessionId: 'sess-x',
      hostTurnId: 'turn-2',
    };

    // Missing consent is a terminal authorization refusal, never a retry wait.
    expect(hydrateStage2ContextWithStatus({ workspaceDir: ws, candidate, now: FIXED_NOW }))
      .toMatchObject({ status: 'unavailable', reason: 'consent_not_authorized', retryable: false });

    const consent = recordConversationIngestionConsent(ws, 'workbuddy', {
      decision: 'granted', decidedVia: 'pd_console', disclosureVersion: 'wb-v1-2026-12-02',
    });
    expect(consent.ok).toBe(true);
    // Missing schema/table with no observations is not a transient ordering wait.
    expect(hydrateStage2ContextWithStatus({ workspaceDir: ws, candidate, now: FIXED_NOW }))
      .toMatchObject({ status: 'unavailable', reason: 'observations_table_missing', retryable: false });

    // A real user_turn anchor whose source_order has not converged yet is retryable.
    const ingested = ingestGovernanceObservations({
      workspaceDir: ws,
      now: FIXED_NOW,
      hostKind: 'workbuddy',
      rolloutIdentity: 'rollout-y',
      rootSessionId: 'sess-y',
      observations: [{
        hostKind: 'workbuddy', rolloutIdentity: 'rollout-y', rootSessionId: 'sess-y',
        hostTurnId: 'turn-2', kind: 'user_turn', logicalObservationKey: 'wb|rollout-y|u2',
        visibleText: '这是错的', source: 'live_hook', completeness: 'complete',
        observedAt: '2026-12-02T10:00:05.000Z',
      }],
    });
    expect(ingested.ok).toBe(true);
    expect(hydrateStage2ContextWithStatus({
      workspaceDir: ws,
      now: FIXED_NOW,
      candidate: {
        logicalObservationKey: 'wb|rollout-y|u2', hostKind: 'workbuddy',
        rolloutIdentity: 'rollout-y', rootSessionId: 'sess-y', hostTurnId: 'turn-2',
      },
    })).toMatchObject({ status: 'unavailable', reason: 'source_order_unproven', retryable: true });
  });

  it('reports a mixed source_order rollout as a retryable unavailable context', () => {
    const ws = makeWorkspace();
    expect(recordConversationIngestionConsent(ws, 'workbuddy', {
      decision: 'granted', decidedVia: 'pd_console', disclosureVersion: 'wb-v1-2026-12-02',
    }).ok).toBe(true);
    expect(ingestGovernanceObservations({
      workspaceDir: ws,
      now: FIXED_NOW,
      hostKind: 'workbuddy',
      rolloutIdentity: 'rollout-mixed-2',
      rootSessionId: 'sess-m',
      observations: [
        {
          hostKind: 'workbuddy', rolloutIdentity: 'rollout-mixed-2', rootSessionId: 'sess-m',
          hostTurnId: 'turn-1', kind: 'assistant_turn', logicalObservationKey: 'wb|rollout-mixed-2|a1',
          recordByteStart: 100, visibleText: 'assistant', source: 'transcript', completeness: 'complete',
          observedAt: '2026-12-02T10:00:00.000Z',
        },
        {
          hostKind: 'workbuddy', rolloutIdentity: 'rollout-mixed-2', rootSessionId: 'sess-m',
          hostTurnId: 'turn-2', kind: 'user_turn', logicalObservationKey: 'wb|rollout-mixed-2|u2',
          recordByteStart: 200, visibleText: '这是错的', source: 'transcript', completeness: 'complete',
          observedAt: '2026-12-02T10:00:05.000Z',
        },
      ],
    }).ok).toBe(true);
    const db = new Database(resolveTrajectoryDbPath(ws));
    db.prepare("UPDATE governance_observations SET source_order = NULL WHERE logical_key = 'wb|rollout-mixed-2|a1'").run();
    db.close();
    expect(hydrateStage2ContextWithStatus({
      workspaceDir: ws,
      now: FIXED_NOW,
      candidate: {
        logicalObservationKey: 'wb|rollout-mixed-2|u2', hostKind: 'workbuddy',
        rolloutIdentity: 'rollout-mixed-2', rootSessionId: 'sess-m', hostTurnId: 'turn-2',
      },
    })).toMatchObject({ status: 'unavailable', reason: 'source_order_mixed', retryable: true });
  });
});
