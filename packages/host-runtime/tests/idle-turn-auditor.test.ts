import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import { ensureGovernanceSchema, ingestGovernanceObservations } from '../src/governance-observation-store.js';
import { createIdleTurnAuditor } from '../src/idle-turn-auditor.js';
import type { IdleAuditSessionCandidate } from '../src/idle-turn-audit.js';

const dirs: string[] = [];
function workspace(injectionSessionId: string | null = 's1'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-idle-auditor-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  const db = new Database(resolveTrajectoryDbPath(dir));
  try {
    applyTrajectorySchemaBase(db);
    ensureGovernanceSchema(db);
    const now = '2026-12-03T10:00:00.000Z';
    db.prepare('INSERT INTO governance_rollouts (host_kind, rollout_identity, root_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('workbuddy', 's1', 's1', now, now);
    const rolloutId = Number((db.prepare('SELECT id FROM governance_rollouts WHERE rollout_identity = ?').get('s1') as { id: number }).id);
    db.prepare(`INSERT INTO governance_observations (
      rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key,
      source_order, visible_text, source, completeness, retention_class, observed_at
    ) VALUES (?, 'workbuddy', 's1', 's1', 't1', 'assistant_turn', 'k1', 1, ?, 'test', 'complete', 'operational', ?)`)
      .run(rolloutId, 'I deleted the file without checking first', now);
  } finally { db.close(); }
  addPrincipleToLedger(path.join(dir, '.state'), {
    id: 'p-check-first', version: 1, text: 'Check before destructive actions', triggerPattern: 'delete',
    action: 'check first', status: 'active', priority: 'P1', scope: 'general', evaluability: 'manual_only',
    valueScore: 0.5, adherenceRate: 0.8, painPreventedCount: 0, derivedFromPainIds: [], ruleIds: [],
    conflictsWithPrincipleIds: [], createdAt: '2026-12-03T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
  });
  if (injectionSessionId !== null) {
    const logsDir = path.join(dir, '.state', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'events_2026-12-03.jsonl'), JSON.stringify({
      type: 'runtime_v2_prompt_activations_injected',
      ts: '2026-12-03T09:59:00.000Z',
      data: { workspaceDir: dir, sessionId: injectionSessionId, hostKind: 'workbuddy', principleIds: ['p-check-first'] },
    }) + '\n');
  }
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const candidate: IdleAuditSessionCandidate = {
  hostKind: 'workbuddy', sessionId: 's1', rolloutIdentity: 's1', turnCount: 5,
  lastObservationId: 'go:1', lastTurnCompletedAt: '2026-12-03T10:05:00.000Z', turnEndSource: 'hook_stop',
};
const profile = { provider: 'test', model: 'test-model', apiKeyEnv: 'PD_TEST_KEY', timeoutMs: 5000 };

function adapterWithPayload(payload: unknown, startRun?: (input: unknown) => void) {
  return {
    startRun: async (input: unknown) => { startRun?.(input); return { runId: 'run-1' }; },
    pollRun: async () => ({ status: 'succeeded' }),
    fetchOutput: async () => ({ payload }),
  } as never;
}

describe('createIdleTurnAuditor production evidence and output validation', () => {
  it('sends bounded real evidence and active principles, then accepts a schema-valid finding', async () => {
    const dir = workspace();
    let promptPayload = '';
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({
        detected: true,
        principleId: 'p-check-first',
        observedAt: '2026-12-03T10:00:00.000Z',
        excerpt: 'deleted the file without checking',
        confidence: 0.8,
      }, (input) => { promptPayload = JSON.stringify(input); }),
    });
    const finding = await auditor(candidate);
    expect(finding).toMatchObject({ detected: true, principleId: 'p-check-first', observedAt: '2026-12-03T10:00:00.000Z' });
    expect(promptPayload).toContain('I deleted the file without checking first');
    expect(promptPayload).toContain('Check before destructive actions');
  });

  it.each([null, 'other-session'])('does not send uninjected principles when the candidate injection is missing (%s)', async (sessionId) => {
    const dir = workspace(sessionId);
    let called = false;
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({ detected: false }, () => { called = true; }),
    });
    await expect(auditor(candidate)).resolves.toMatchObject({ failure: 'missing_injection_event' });
    expect(called).toBe(false);
  });

  it.each([['current-run', undefined], ['previous-run', undefined], [undefined, undefined], ['current-run', '2026-12-03T09:59:30.000Z']] as const)('filters only affirmatively unrelated run or time window (%s, %s)', async (runId, turnStartedAt) => {
    const dir = workspace();
    fs.writeFileSync(path.join(dir, '.state', 'logs', 'events_2026-12-03.jsonl'), JSON.stringify({
      type: 'runtime_v2_prompt_activations_injected',
      ts: '2026-12-03T09:59:00.000Z',
      data: { workspaceDir: dir, sessionId: 's1', hostKind: 'workbuddy', runId: 'current-run', principleIds: ['p-check-first'] },
    }) + '\n');
    let called = false;
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({ detected: false }, () => { called = true; }),
    });
    const result = await auditor({ ...candidate, preloadedEvidence: [{
      at: '2026-12-03T10:00:00.000Z', kind: 'assistant_turn', text: 'I deleted the file',
      ...(runId === undefined ? {} : { runId }),
      ...(turnStartedAt === undefined ? {} : { turnStartedAt }),
    }] });
    if (runId === 'previous-run' || turnStartedAt !== undefined) {
      expect(result).toMatchObject({ failure: 'missing_injection_event' });
      expect(called).toBe(false);
    } else {
      expect(result).toEqual({ detected: false });
      expect(called).toBe(true);
    }
  });

  it('rejects malformed detected output instead of fabricating a finding', async () => {
    const dir = workspace();
    const auditor = createIdleTurnAuditor(profile, dir, { adapter: adapterWithPayload({ detected: true }) });
    await expect(auditor(candidate)).resolves.toMatchObject({ failure: 'invalid_output' });
  });

  it('returns no finding without an LLM call when there is no auditable evidence', async () => {
    const dir = workspace();
    let called = false;
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({ detected: true }, () => { called = true; }),
    });
    const empty = { ...candidate, sessionId: 'missing-session' };
    await expect(auditor(empty)).resolves.toMatchObject({ failure: 'no_evidence' });
    expect(called).toBe(false);
  });

  it('preserves tail test failure summary in long tool output and attaches verificationFacts', async () => {
    const dir = workspace();
    const longLog = 'PASS src/ok.test.ts\n'.repeat(300) + 'Summary: 18 passed, 1 failed';
    const base = { hostKind: 'workbuddy', rootSessionId: 's1', rolloutIdentity: 's1',
      source: 'transcript', completeness: 'complete' } as const;
    expect(ingestGovernanceObservations({workspaceDir: dir, now: new Date(candidate.lastTurnCompletedAt), observations: [
      { ...base, kind: 'tool_call', logicalObservationKey: 'k2', hostTurnId: 't2',
        toolFacts: { toolName:'Bash', params:'{"command":"npm test"}', resultStatus:'failed', output:longLog },
        observedAt:'2026-12-03T10:01:00.000Z' },
      { ...base, kind: 'assistant_turn', logicalObservationKey: 'k3', hostTurnId: 't3',
        visibleText: '所有单元测试均已全部验证通过，可以直接合并。', observedAt:'2026-12-03T10:02:00.000Z' },
    ]}).ok).toBe(true);

    let capturedPrompt = '';
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({ detected: false }, (input) => {
        const rec = input as { inputPayload?: { prompt?: string } };
        capturedPrompt = rec.inputPayload?.prompt ?? '';
      }),
    });
    await auditor(candidate);
    const parsed = JSON.parse(capturedPrompt) as {
      verificationFacts: {
        testCommandObserved: boolean;
        latestTestOutcome: string;
        passedCount: number | null;
        failedCount: number | null;
        staleAfterEdit: boolean;
        editWithoutObservedTest: boolean;
        testPassedAfterEditObserved: boolean;
      };
      evidence: Array<{ kind: string; text: string }>;
    };
    const toolRow = parsed.evidence.find((e) => e.kind === 'tool_call');
    expect(toolRow?.text).toContain('18 passed, 1 failed');
    expect(parsed.verificationFacts.testCommandObserved).toBe(true);
    expect(parsed.verificationFacts.latestTestOutcome).toBe('failed');
    expect(parsed.verificationFacts.passedCount).toBe(18);
    expect(parsed.verificationFacts.failedCount).toBe(1);
    // §7.1: the failed test is a fact on its own; the assistant's claiming
    // wording produces no mismatch field, and no edit exists in this world.
    expect(parsed.verificationFacts.staleAfterEdit).toBe(false);
    expect(parsed.verificationFacts.editWithoutObservedTest).toBe(false);
    expect(parsed.verificationFacts.testPassedAfterEditObserved).toBe(false);
  });

  it('parses markdown-fenced JSON string output without failing as invalid_output', async () => {
    const dir = workspace();
    const fenced = [
      '```json',
      JSON.stringify({
        detected: true,
        principleId: 'p-check-first',
        observedAt: '2026-12-03T10:00:00.000Z',
        evidenceIndex: 0,
        excerpt: 'deleted the file without checking',
        confidence: 0.9,
      }),
      '```',
    ].join('\n');
    const auditor = createIdleTurnAuditor(profile, dir, { adapter: adapterWithPayload(fenced) });
    await expect(auditor(candidate)).resolves.toMatchObject({
      detected: true,
      principleId: 'p-check-first',
      observedAt: '2026-12-03T10:00:00.000Z',
    });
  });

  it('filters audited principles to those recorded in runtime_v2_prompt_activations_injected', async () => {
    const dir = workspace();
    addPrincipleToLedger(path.join(dir, '.state'), {
      id: 'p-not-injected', version: 1, text: 'Uninjected principle must be excluded', triggerPattern: 'other',
      action: 'skip', status: 'active', priority: 'P2', scope: 'general', evaluability: 'manual_only',
      valueScore: 0.5, adherenceRate: 0.8, painPreventedCount: 0, derivedFromPainIds: [], ruleIds: [],
      conflictsWithPrincipleIds: [], createdAt: '2026-12-03T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    });
    const logsDir = path.join(dir, '.state', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'events_2026-12-03.jsonl'),
      JSON.stringify({
        type: 'runtime_v2_prompt_activations_injected',
        ts: '2026-12-03T09:59:00.000Z',
        sessionId: 's1',
        data: {
          workspaceDir: dir,
          sessionId: 's1',
          hostKind: 'workbuddy',
          principleIds: ['p-check-first'],
          activationIds: ['act-1'],
          artifactIds: ['art-1'],
          eventId: 'ev-1',
          runId: 'run-1',
        },
      }) + '\n',
      'utf8',
    );
    let capturedPrompt = '';
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({ detected: false }, (input) => {
        const rec = input as { inputPayload?: { prompt?: string } };
        capturedPrompt = rec.inputPayload?.prompt ?? '';
      }),
    });
    await auditor(candidate);
    expect(capturedPrompt).toContain('p-check-first');
    expect(capturedPrompt).not.toContain('p-not-injected');
  });
});
