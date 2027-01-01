import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as runtime from '@principles/core/runtime';
import { createRuntimeStateHandle } from '@principles/core/runtime';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import { handleEvidenceDispositionRoute } from '../../../src/server/routes/evidence-disposition.js';

const dirs: string[] = [];

function createMockReq(method: string, url: string, body?: unknown): IncomingMessage {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const stream = Readable.from([Buffer.from(payload, 'utf8')]) as unknown as IncomingMessage;
  stream.method = method;
  stream.url = url;
  stream.headers = { 'content-type': 'application/json' };
  return stream;
}

function createMockRes() {
  let statusCode = 200;
  let body = '';
  const res = {
    writeHead(code: number) { statusCode = code; return res; },
    end(chunk?: string) { if (chunk) body += chunk; },
  } as unknown as ServerResponse;
  return {
    res,
    read() {
      return { statusCode, json: JSON.parse(body) as { success: boolean; data?: Record<string, unknown>; error?: string } };
    },
  };
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Console /api/governance/evidence-disposition & reuse-queue operation loop (R2-8)', () => {
  it('lists reuse_pending_owner candidates with recommendation & impacts and executes defer via server authority', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-console-disp-'));
    dirs.push(workspaceDir);
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    try {
      const db = handle.stateManager.connection.getDb();
      const now = '2027-01-01T00:00:00.000Z';
      const stateDir = path.join(workspaceDir, '.state');
      fs.mkdirSync(stateDir, { recursive: true });
      addPrincipleToLedger(stateDir, {
        id: '11111111-1111-4111-8111-111111111111',
        version: 1,
        text: 'Check tests before committing changes',
        triggerPattern: 'before git commit',
        action: 'run unit tests',
        status: 'active',
        priority: 'P1',
        scope: 'general',
        evaluability: 'manual_only',
        valueScore: 0,
        adherenceRate: 0,
        painPreventedCount: 0,
        derivedFromPainIds: ['p-orig'],
        ruleIds: [],
        conflictsWithPrincipleIds: [],
        createdAt: now,
        updatedAt: now,
      });

      const recReuse = {
        kind: 'principle',
        recommendationRef: 'p-reuse-1',
        description: 'Always run unit tests before committing code changes',
        abstractedPrinciple: 'Check tests before committing changes',
        triggerPattern: 'before git commit',
        action: 'run unit tests',
      };
      const recCreate = {
        kind: 'principle',
        recommendationRef: 'p-create-1',
        description: 'Check table schema before running migrations',
        abstractedPrinciple: 'Verify SQLite schema before running any database migration',
        triggerPattern: 'before db migration',
        action: 'inspect sqlite_master',
      };
      const validEnvelope = JSON.stringify({
        valid: true,
        diagnosisId: 't-1',
        schemaVersion: 'diagnostician-output-v2',
        summary: 'test diagnosis',
        rootCause: 'test root cause',
        confidence: 0.9,
        violatedPrinciples: [],
        evidence: [{ sourceRef: 'ev-1', note: 'test' }],
        recommendations: [recReuse, recCreate],
      });
      const validAdmission = JSON.stringify({
        schemaVersion: 1,
        currentEvaluationId: 'ae-1',
        evaluations: [{
          evaluationId: 'ae-1',
          decision: 'admitted',
          reason: 'admitted',
          nextAction: 'intake',
          evaluatedAt: now,
          policyVersion: 'v1',
          provenance: 'test',
          inputEvidenceCount: 1,
          ownerStatementPresent: true,
          recommendationKind: 'principle',
          confidence: 0.9,
          materialFingerprint: 'fp-1',
        }],
        processing: { state: 'awaiting_owner', attempts: 1, blockedReason: 'reuse_pending_owner' },
      });
      db.prepare(`INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, created_at, updated_at)
        VALUES ('t-1', 'diagnostician', 'succeeded', 'p-1', 0, 3, ?, ?)`).run(now, now);
      db.prepare(`INSERT INTO runs (run_id, task_id, runtime_kind, attempt_number, started_at, ended_at, execution_status, output_payload, created_at, updated_at)
        VALUES ('r-1', 't-1', 'pi-ai', 1, ?, ?, 'succeeded', ?, ?, ?)`).run(now, now, validEnvelope, now, now);
      db.prepare(`INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at)
        VALUES ('a-1', 'r-1', 't-1', 'diagnosis', ?, ?)`).run(validEnvelope, now);
      db.prepare(`INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, title, description, source_recommendation_json, idempotency_key, recommendation_kind, status, admission_json, created_at)
        VALUES ('c-reuse-1', 'a-1', 't-1', 'r-1', 'Check tests before commit', 'Always run unit tests before committing code changes', ?, 'idem-1', 'principle', 'pending', ?, ?)`).run(
        JSON.stringify(recReuse),
        validAdmission,
        now,
      );
      db.prepare(`INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, title, description, source_recommendation_json, idempotency_key, recommendation_kind, status, admission_json, created_at)
        VALUES ('c-create-1', 'a-1', 't-1', 'r-1', 'Verify SQLite schema before migration', 'Check table schema before running migrations', ?, 'idem-2', 'principle', 'pending', ?, ?)`).run(
        JSON.stringify(recCreate),
        validAdmission,
        now,
      );
    } finally {
      await handle.close();
    }

    // 1. GET /api/governance/evidence-disposition?surface=companion
    const compRes = createMockRes();
    await handleEvidenceDispositionRoute(
      createMockReq('GET', '/api/governance/evidence-disposition?surface=companion'),
      compRes.res,
      { workspaceDir, subPath: '' },
    );
    const compOut = compRes.read();
    expect(compOut.statusCode).toBe(200);
    expect(compOut.json.success).toBe(true);
    expect((compOut.json.data?.attention as unknown[]).length).toBe(2);

    // 2. GET /api/governance/evidence-disposition/reuse-queue
    const listRes = createMockRes();
    await handleEvidenceDispositionRoute(
      createMockReq('GET', '/api/governance/evidence-disposition/reuse-queue'),
      listRes.res,
      { workspaceDir, subPath: '/reuse-queue' },
    );
    const listOut = listRes.read();
    expect(listOut.statusCode).toBe(200);
    expect(listOut.json.success).toBe(true);
    const items = listOut.json.data?.items as Array<{
      candidateId: string;
      recommendedAction: string;
      recommendationRationale: string;
      matches: Array<{ principleId: string; text: string }>;
      impacts: { reuse: string; create: string; defer: string };
    }>;
    expect(items).toHaveLength(2);
    const reuseItem = items.find((i) => i.candidateId === 'c-reuse-1')!;
    expect(reuseItem.recommendationRationale.length).toBeGreaterThan(5);
    expect(reuseItem.matches.length).toBeGreaterThanOrEqual(1);
    expect(reuseItem.matches[0]?.principleId).toBe('11111111-1111-4111-8111-111111111111');
    expect(reuseItem.impacts.reuse).toBeTruthy();
    expect(reuseItem.impacts.create).toBeTruthy();
    expect(reuseItem.impacts.defer).toBeTruthy();

    const failedComparison = createMockRes();
    const shortlist = vi.spyOn(runtime, 'buildReuseShortlist').mockImplementationOnce(() => {
      throw new Error('comparison read interrupted');
    });
    try {
      await handleEvidenceDispositionRoute(
        createMockReq('GET', '/api/governance/evidence-disposition/reuse-queue?limit=1'),
        failedComparison.res, { workspaceDir, subPath: '/reuse-queue' },
      );
      expect(failedComparison.read().json.data?.items).toEqual([
        expect.objectContaining({ recommendedAction: 'unavailable', matches: [] }),
      ]);
    } finally {
      shortlist.mockRestore();
    }

    const target = items[1]!.candidateId;
    const linked = createMockRes();
    await handleEvidenceDispositionRoute(
      createMockReq('GET', '/api/governance/evidence-disposition/reuse-queue?limit=1&target=' + target),
      linked.res, { workspaceDir, subPath: '/reuse-queue' },
    );
    expect(linked.read().json.data?.items).toEqual([expect.objectContaining({ candidateId: target })]);

    // A late queued notification targets the 51st actual candidate. Keep
    // ordinary ordering, total and offset boundaries; no duplicate target.
    const pagingHandle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
    try {
      const db = pagingHandle.stateManager.connection.getDb();
      const add = db.prepare(`INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, title, description, source_recommendation_json, idempotency_key, recommendation_kind, status, admission_json, created_at)
        SELECT ?, artifact_id, task_id, source_run_id, title, description, source_recommendation_json, ?, recommendation_kind, status, admission_json, ? FROM principle_candidates WHERE candidate_id = 'c-reuse-1'`);
      for (let i = 1; i <= 49; i++) {
        const id = 'c-page-' + String(i).padStart(2, '0');
        add.run(id, id, '2027-01-02T00:00:00.000Z');
      }
      const page = async (query: string) => {
        const result = createMockRes();
        await handleEvidenceDispositionRoute(createMockReq('GET', '/api/governance/evidence-disposition/reuse-queue?' + query), result.res, { workspaceDir, subPath: '/reuse-queue' });
        expect(result.read().statusCode).toBe(200);
        return result.read().json.data as { items: { candidateId: string }[]; total: number; activeTotal: number; deferredTotal: number; hasMore: boolean };
      };
      const ordinary = await page('offset=0');
      expect(ordinary.total).toBe(51);
      expect(ordinary.activeTotal).toBe(51);
      expect(ordinary.deferredTotal).toBe(0);
      expect(ordinary.items).toHaveLength(50);
      expect(ordinary.items.some(x => x.candidateId === 'c-page-49')).toBe(false);
      const targeted = await page('offset=0&target=c-page-49');
      expect(targeted.items[0]?.candidateId).toBe('c-page-49');
      expect(targeted.total).toBe(51);
      expect(targeted.activeTotal).toBe(51);
      expect(targeted.hasMore).toBe(true);
      const tail = await page('offset=50&target=c-page-49');
      expect(tail.hasMore).toBe(false);
      expect(new Set([...targeted.items, ...tail.items].map(x => x.candidateId)).size).toBe(51);
      expect(tail.items).toHaveLength(1);
      expect((await page('target=another-workspace-candidate')).items).toEqual(ordinary.items);
      db.prepare("UPDATE principle_candidates SET status='consumed', consumed_at='2027-01-02T00:01:00.000Z' WHERE candidate_id='c-page-49'").run();
      const consumed = await page('target=c-page-49');
      expect(consumed.total).toBe(50);
      expect(consumed.activeTotal).toBe(50);
      expect(consumed.items.some(x => x.candidateId === 'c-page-49')).toBe(false);
      expect(consumed.hasMore).toBe(false);
      db.prepare("DELETE FROM principle_candidates WHERE candidate_id LIKE 'c-page-%'").run();
    } finally { await pagingHandle.close(); }

    // 3. POST /reuse-queue/c-reuse-1/decide (defer)
    const deferRes = createMockRes();
    await handleEvidenceDispositionRoute(
      createMockReq('POST', '/api/governance/evidence-disposition/reuse-queue/c-reuse-1/decide', { action: 'defer' }),
      deferRes.res,
      { workspaceDir, subPath: '/reuse-queue/c-reuse-1/decide', ownerIdentity: { ownerId: 'owner-1', credentialId: 'cred-1' } },
    );
    const deferOut = deferRes.read();
    expect(deferOut.statusCode).toBe(200);
    expect(deferOut.json.success).toBe(true);
    expect(deferOut.json.data?.status).toBe('deferred');

    for (const [query, expected] of [['', 'c-create-1'], ['?deferred=1', 'c-reuse-1']]) {
      const queue = createMockRes();
      await handleEvidenceDispositionRoute(
        createMockReq('GET', '/api/governance/evidence-disposition/reuse-queue' + query),
        queue.res, { workspaceDir, subPath: '/reuse-queue' },
      );
      expect(queue.read().json.data?.items).toEqual([expect.objectContaining({ candidateId: expected })]);
    }
    const attention = createMockRes();
    await handleEvidenceDispositionRoute(
      createMockReq('GET', '/api/governance/evidence-disposition?surface=companion'),
      attention.res, { workspaceDir, subPath: '' },
    );
    expect(attention.read().json.data?.attention).toHaveLength(1);

    // Deferred is a user-recoverable list, not an engineering sample.
    // Even when old failures fill the diagnostic cap, its one candidate
    // must remain discoverable in the existing deferred queue (and not
    // count as an active Owner notice).
    const deferredHandle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
    try {
      const db = deferredHandle.stateManager.connection.getDb();
      const addFailure = db.prepare(`INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, created_at, updated_at)
        VALUES (?, 'diagnostician', 'failed', 'p-1', 3, 3, ?, ?)`);
      for (let i = 0; i < 250; i++) {
        addFailure.run('deferred-cap-fixture-' + i, '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z');
      }
      const held = createMockRes();
      await handleEvidenceDispositionRoute(
        createMockReq('GET', '/api/governance/evidence-disposition/reuse-queue?deferred=1'),
        held.res, { workspaceDir, subPath: '/reuse-queue' },
      );
      expect(held.read().json.data).toMatchObject({
        total: 1, activeTotal: 1, deferredTotal: 1,
        items: [expect.objectContaining({ candidateId: 'c-reuse-1' })],
      });
      const afterFailure = createMockRes();
      await handleEvidenceDispositionRoute(createMockReq('GET', '/api/governance/evidence-disposition?surface=companion'), afterFailure.res, {workspaceDir, subPath:''});
      expect(afterFailure.read().json.data?.attention).toEqual([expect.objectContaining({subject:'candidate/c-create-1'})]);
    } finally {
      deferredHandle.stateManager.connection.getDb().prepare("DELETE FROM tasks WHERE task_id LIKE 'deferred-cap-fixture-%'").run();
      await deferredHandle.close();
    }

    // 4. POST /reuse-queue/c-reuse-1/decide (reuse onto existing principle)
    const reuseRes = createMockRes();
    await handleEvidenceDispositionRoute(
      createMockReq('POST', '/api/governance/evidence-disposition/reuse-queue/c-reuse-1/decide', {
        action: 'reuse',
        selectedPrincipleId: '11111111-1111-4111-8111-111111111111',
      }),
      reuseRes.res,
      { workspaceDir, subPath: '/reuse-queue/c-reuse-1/decide', ownerIdentity: { ownerId: 'owner-1', credentialId: 'cred-1' } },
    );
    const reuseOut = reuseRes.read();
    expect(reuseOut.statusCode).toBe(200);
    expect(reuseOut.json.success).toBe(true);
    expect(reuseOut.json.data?.status).toBe('reused');
    expect(reuseOut.json.data?.principleId).toBe('11111111-1111-4111-8111-111111111111');

    // 5. POST /reuse-queue/c-create-1/decide (create new principle)
    const createRes = createMockRes();
    await handleEvidenceDispositionRoute(
      createMockReq('POST', '/api/governance/evidence-disposition/reuse-queue/c-create-1/decide', {
        action: 'create',
      }),
      createRes.res,
      { workspaceDir, subPath: '/reuse-queue/c-create-1/decide', ownerIdentity: { ownerId: 'owner-1', credentialId: 'cred-1' } },
    );
    const createOut = createRes.read();
    expect(createOut.statusCode).toBe(200);
    expect(createOut.json.success).toBe(true);
    expect(createOut.json.data?.status).toBe('created');
    expect(typeof createOut.json.data?.principleId).toBe('string');

    // A stale defer click cannot rewrite an already consumed candidate.
    const snapshot = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
    const before = snapshot.stateManager.connection.getDb().prepare('SELECT status, admission_json FROM principle_candidates WHERE candidate_id = ?').get('c-reuse-1');
    await snapshot.close();
    expect(before).toMatchObject({ status: 'consumed' });
    const staleDefer = createMockRes();
    await handleEvidenceDispositionRoute(
      createMockReq('POST', '/api/governance/evidence-disposition/reuse-queue/c-reuse-1/decide', { action:'defer' }),
      staleDefer.res,
      { workspaceDir, subPath: '/reuse-queue/c-reuse-1/decide', ownerIdentity: { ownerId: 'owner-1', credentialId: 'cred-1' } },
    );
    expect(staleDefer.read().statusCode).toBe(409);
    const verify = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
    try {
      expect(verify.stateManager.connection.getDb().prepare('SELECT status, admission_json FROM principle_candidates WHERE candidate_id = ?').get('c-reuse-1')).toEqual(before);
    } finally { await verify.close(); }

    // 6. Queue is now empty after both items were resolved!
    const afterRes = createMockRes();
    await handleEvidenceDispositionRoute(
      createMockReq('GET', '/api/governance/evidence-disposition/reuse-queue'),
      afterRes.res,
      { workspaceDir, subPath: '/reuse-queue' },
    );
    expect((afterRes.read().json.data?.items as unknown[]).length).toBe(0);
  });
});
