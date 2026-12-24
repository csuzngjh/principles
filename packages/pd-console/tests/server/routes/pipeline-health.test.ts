/**
 * SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §3.4 — GET /api/pipeline-health.
 *
 * Focus: route wiring + the honesty contract. The metric VALUES are unit-tested
 * in principles-core; here we prove the route (a) validates input, (b) honours
 * the feature flag, (c) reports UNKNOWN instead of fabricated zeros, and
 * (d) reads a REAL state.db through the owning stores.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { handlePipelineHealthRoute, disposePipelineHealthModels } from '../../../src/server/routes/pipeline-health.js';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { RuntimeStateManager, SqliteConnection } from '@principles/core/runtime';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';

function createMockRequest(method: string, url: string): IncomingMessage {
  return { method, url } as unknown as IncomingMessage;
}

function createMockResponse(): ServerResponse {
  const res = {
    headersSent: false,
    statusCode: 200,
    _headers: {} as Record<string, string>,
    _body: '',
    writeHead: (statusCode: number, headers?: Record<string, string>) => {
      (res as unknown as { statusCode: number }).statusCode = statusCode;
      if (headers) Object.assign(res._headers, headers);
      return res;
    },
    end: (data?: string) => {
      if (data !== undefined) (res as unknown as { _body: string })._body = data;
      return res;
    },
  };
  return res as unknown as ServerResponse;
}

function rawBody<T>(res: ServerResponse): T {
  return JSON.parse((res as unknown as { _body: string })._body) as T;
}

/** Unwrap the `{success:true, data}` envelope used by sendSuccess. */
function body<T>(res: ServerResponse): T {
  return rawBody<{ success: true; data: T }>(res).data;
}

let tmpDir: string;
let workspaceDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pipeline-health-test-'));
  workspaceDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
});

afterEach(() => {
  disposePipelineHealthModels();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('handlePipelineHealthRoute', () => {
  it('separates accepted turn reminders from successful settlements and actual host outcomes', async () => {
    const connection = new SqliteConnection({ workspaceDir });
    connection.getDb();
    try {
      const ledger = new SqliteDecisionLedgerStore(connection);
      for (const id of ['completed:ok', 'timeout', 'missing']) {
        ledger.recordApplicable({
          ruleId: 'policy', ruleLineageId: 'lineage', artifactId: 'art', activationId: 'act',
          mode: 'live', hostKind: 'openclaw', projectWorkspacePath: workspaceDir, hostSessionId: 's', toolCallId: id,
          exprResult: 'true', conclusion: 'observe', missing: { acts: [], customChecks: [] },
          trace: { conditions: [], unknownFacts: [], notes: ['pushback_sent', 'pushback_settled:' + id] },
          facts: {}, advisoryDelivered: false,
        }, new Date());
      }
    } finally { connection.close(); }
    const res = createMockResponse();
    await handlePipelineHealthRoute(createMockRequest('GET', '/api/pipeline-health'), res, { workspaceDir });
    expect(body<unknown>(res)).toMatchObject({ outcomes: {
      decisions: [{ accepted: 3, settled: 1, delivered: 0, observations: 3 }], hostOutcome: 'INCONCLUSIVE',
    } });
  });

  it('counts only the linked sender receipt, preserves old note-only evidence, and does not claim unknown delivery', async () => {
    const connection = new SqliteConnection({ workspaceDir });
    connection.getDb();
    try {
      const ledger = new SqliteDecisionLedgerStore(connection);
      const now = new Date();
      const dayStart = now.toISOString().slice(0, 10) + 'T00:00:00.000Z';
      for (const status of ['reserved', 'accepted', 'settled', 'failed'] as const) {
        const key = 'pd-pushback:linked-' + status;
        const decisions = ['sender', 'observer'].map((id) => ({
          ruleId: id, ruleLineageId: 'lineage-' + id, artifactId: 'art-' + id, activationId: 'act-' + id,
          mode: 'live' as const, hostKind: 'openclaw' as const, projectWorkspacePath: workspaceDir,
          hostSessionId: 's', toolCallId: 'turn_end:' + status,
          exprResult: 'true' as const, conclusion: 'observe' as const, missing: { acts: [], customChecks: [] },
          trace: { conditions: [], unknownFacts: [], notes: ['evaluation_point:turn_end', 'pushback_key:' + key] },
          facts: {}, advisoryDelivered: false,
        }));
        expect(ledger.recordTurnEndEvaluations({
          decisions, pushbackKey: key, selected: {
            index: 0, reservation: { pushbackKey: key, hostKind: 'openclaw', projectWorkspacePath: workspaceDir,
              hostSessionId: 's', dayStart, ruleId: 'sender', activationId: 'act-sender', cap: 5 },
          },
        }, now)).toMatchObject({ kind: 'recorded', slot: 'reserved' });
        if (status !== 'reserved') {
          expect(ledger.recordTurnEndPushbackOutcome(key, {
            status, detail: status === 'settled' ? 'pushback_settled:completed:ok' : null,
          }, now)).toBe(true);
        }
      }
      ledger.recordApplicable({
        ruleId: 'sender', ruleLineageId: 'lineage-sender', artifactId: 'art-sender', activationId: 'act-sender',
        mode: 'live', hostKind: 'openclaw', projectWorkspacePath: workspaceDir, hostSessionId: 's', toolCallId: 'turn_end:legacy',
        exprResult: 'true', conclusion: 'observe', missing: { acts: [], customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: ['evaluation_point:turn_end', 'pushback_sent', 'pushback_settled:completed:ok'] },
        facts: {}, advisoryDelivered: false,
      }, now);
    } finally { connection.close(); }
    const res = createMockResponse();
    await handlePipelineHealthRoute(createMockRequest('GET', '/api/pipeline-health'), res, { workspaceDir });
    expect(body<unknown>(res)).toMatchObject({ outcomes: {
      decisions: expect.arrayContaining([
        expect.objectContaining({ rule: 'sender', observations: 5, accepted: 3, settled: 2 }),
        expect.objectContaining({ rule: 'observer', observations: 4, accepted: 0, settled: 0 }),
      ]), hostOutcome: 'INCONCLUSIVE',
    } });
  });

  it('rejects non-GET requests', async () => {
    const res = createMockResponse();
    await handlePipelineHealthRoute(createMockRequest('POST', '/api/pipeline-health'), res, { workspaceDir });
    expect(res.statusCode).toBe(405);
  });

  it('rejects a non-numeric window instead of silently defaulting', async () => {
    const res = createMockResponse();
    await handlePipelineHealthRoute(createMockRequest('GET', '/api/pipeline-health?window=abc'), res, { workspaceDir });
    expect(res.statusCode).toBe(400);
  });

  it('reports UNKNOWN (available:false, never 0) when state.db does not exist yet', async () => {
    const res = createMockResponse();
    await handlePipelineHealthRoute(createMockRequest('GET', '/api/pipeline-health'), res, { workspaceDir });
    expect(res.statusCode).toBe(200);

    const data = body<{
      metrics: {
        queue: { painQueueDepth: number };
        reliability: { leaseRenewalFailureCount: { available: boolean; value: number | null; reason?: string } };
        tokens: { tokensPerPain: { available: boolean } };
      };
      nextAction: string;
    }>(res);

    expect(data.metrics.queue.painQueueDepth).toBe(0);
    expect(data.metrics.reliability.leaseRenewalFailureCount.available).toBe(false);
    expect(data.metrics.reliability.leaseRenewalFailureCount.value).toBeNull();
    expect(typeof data.metrics.reliability.leaseRenewalFailureCount.reason).toBe('string');
    expect(data.metrics.tokens.tokensPerPain.available).toBe(false);
    expect(data.nextAction).toContain('UNKNOWN');
  });

  it('derives real queue metrics from a real state.db', async () => {
    const manager = new RuntimeStateManager({ workspaceDir });
    await manager.initialize();
    try {
      await manager.createTask({ taskId: 'parent-1', taskKind: 'diagnostician', status: 'pending', attemptCount: 0, maxAttempts: 3 });
      await manager.createTask({ taskId: 'parent-2', taskKind: 'diagnostician', status: 'retry_wait', attemptCount: 1, maxAttempts: 3 });
      await manager.createTask({ taskId: 'dreamer-1', taskKind: 'dreamer', status: 'pending', attemptCount: 0, maxAttempts: 3 });
    } finally {
      await manager.close();
    }

    const res = createMockResponse();
    await handlePipelineHealthRoute(createMockRequest('GET', '/api/pipeline-health?window=6'), res, { workspaceDir });
    expect(body<unknown>(res)).toMatchObject({ outcomes: {
      queue: expect.arrayContaining([expect.objectContaining({ kind: 'diagnostician', status: 'retry_wait', count: 1, attempts: 1 })]),
      cohort: expect.arrayContaining([expect.objectContaining({ kind: 'diagnostician', total: 2, succeeded: 0, successRate: 0, measuredWaits: 0, meanWaitMs: null })]),
      modelCalls: null, modelCost: null, reviewedApprovals: 0,
      decisions: [], hostOutcome: 'INCONCLUSIVE', labels: 0,
    } });
    expect(res.statusCode).toBe(200);

    const data = body<{
      windowHours: number;
      metrics: {
        queue: { painQueueDepth: number; readyQueueDepth: number; retryQueueDepth: number; oldestPendingAgeMs: number | null };
        stages: { a: { sampleCount: number } };
        lineage: { available: boolean };
      };
    }>(res);

    expect(data.windowHours).toBe(6);
    expect(data.metrics.queue.painQueueDepth).toBe(2);
    expect(data.metrics.queue.retryQueueDepth).toBe(0); // retry_wait parents are reported as pain queue, not runner queue
    expect(data.metrics.queue.readyQueueDepth).toBe(1);
    expect(data.metrics.queue.oldestPendingAgeMs).not.toBeNull();
    expect(data.metrics.stages.a.sampleCount).toBe(0);
    expect(data.metrics.lineage.available).toBe(false);
  });

  it('fails loud instead of reporting an empty health page when state.db is unreadable', async () => {
    const dbPath = resolveStateDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, 'this is not a sqlite database');

    const res = createMockResponse();
    await handlePipelineHealthRoute(createMockRequest('GET', '/api/pipeline-health'), res, { workspaceDir });

    expect(res.statusCode).toBe(500);
    expect(rawBody<{ error: string }>(res).error).toBe('pipeline_health_read_error');
  });
});
