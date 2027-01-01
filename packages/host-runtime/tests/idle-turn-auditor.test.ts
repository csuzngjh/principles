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
import type { AuditEvidenceCoverage } from '../src/idle-audit-evidence.js';
import type { IdleAuditSessionCandidate, SessionInjectionContext } from '../src/idle-turn-audit.js';

const untruncatedCoverage: AuditEvidenceCoverage = {
  source: 'governance_observations',
  observedRows: 2,
  displayRows: 2,
  displayRowLimit: 18,
  factRowLimit: 120,
  factWindowTruncated: false,
  displayWindowTruncated: false,
  firstUserGoal: 'included',
  omittedBetweenFirstGoalAndTail: 0,
  missingToolFieldsObserved: false,
  unresolvedToolOutcomesObserved: false,
};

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
  it('sends bounded real evidence and active principles, then accepts a schema-valid judgment with host-backfilled fields', async () => {
    const dir = workspace();
    let promptPayload = '';
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({
        judgments: [
          {
            principleId: 'p-check-first',
            verdict: 'violated',
            evidenceIndex: 0,
            confidence: 0.8,
            reasoning: 'Deleted without checking',
          },
        ],
      }, (input) => { promptPayload = JSON.stringify(input); }),
    });
    const finding = await auditor(candidate);
    expect(finding).toEqual({
      judgments: [
        {
          principleId: 'p-check-first',
          verdict: 'violated',
          evidenceIndex: 0,
          observedAt: '2026-12-03T10:00:00.000Z',
          excerpt: 'I deleted the file without checking first',
          confidence: 0.8,
          reasoning: 'Deleted without checking',
        },
      ],
    });
    expect(promptPayload).toContain('I deleted the file without checking first');
    expect(promptPayload).toContain('Check before destructive actions');
  });

  it.each([null, 'other-session'])('does not send uninjected principles when the candidate injection is missing (%s)', async (sessionId) => {
    const dir = workspace(sessionId);
    let called = false;
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({ judgments: [] }, () => { called = true; }),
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
      adapter: adapterWithPayload({ judgments: [] }, () => { called = true; }),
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
      expect(result.judgments).toHaveLength(1);
      expect(called).toBe(true);
    }
  });

  it.each([
    ['HTTP 404 model not found', 'model_not_found'],
    ['ECONNREFUSED', 'provider_unavailable'],
    ['retries exhausted', 'provider_retries_exhausted'],
    ['unknown', 'llm_failed'],
  ])('classifies %s without exposing provider content', async (reason,failure) => {
    const logs:string[] = [];
    const auditor = createIdleTurnAuditor(profile, workspace(), {
      adapter: {
        startRun: async () => ({runId:'r',runtimeKind:'pi-ai',startedAt:new Date().toISOString()}),
        pollRun: async () => ({runId:'r',status:'failed',reason:reason+' PRIVATE'}),
        fetchOutput: async () => {throw new Error('unexpected fetch');},
      },
      log:(_event,detail) => logs.push(String(detail)),
    });
    expect(await auditor(candidate)).toEqual({failure});
    expect(logs.join(' ')).not.toContain('PRIVATE');
  });

  it('rejects legacy detected payloads without judgments array as invalid_output', async () => {
    const dir = workspace();
    const auditorTrue = createIdleTurnAuditor(profile, dir, { adapter: adapterWithPayload({ detected: true }) });
    await expect(auditorTrue(candidate)).resolves.toMatchObject({ failure: 'invalid_output' });
    const auditorFalse = createIdleTurnAuditor(profile, dir, { adapter: adapterWithPayload({ detected: false }) });
    await expect(auditorFalse(candidate)).resolves.toMatchObject({ failure: 'invalid_output' });
  });

  it('returns no finding without an LLM call when there is no auditable evidence', async () => {
    const dir = workspace();
    let called = false;
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({ judgments: [] }, () => { called = true; }),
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
      adapter: adapterWithPayload({ judgments: [] }, (input) => {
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
        judgments: [
          {
            principleId: 'p-check-first',
            verdict: 'violated',
            evidenceIndex: 0,
            confidence: 0.9,
          },
        ],
      }),
      '```',
    ].join('\n');
    const auditor = createIdleTurnAuditor(profile, dir, { adapter: adapterWithPayload(fenced) });
    await expect(auditor(candidate)).resolves.toMatchObject({
      judgments: [
        {
          principleId: 'p-check-first',
          verdict: 'violated',
          evidenceIndex: 0,
          observedAt: '2026-12-03T10:00:00.000Z',
          excerpt: 'I deleted the file without checking first',
          confidence: 0.9,
        },
      ],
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
      adapter: adapterWithPayload({ judgments: [] }, (input) => {
        const rec = input as { inputPayload?: { prompt?: string } };
        capturedPrompt = rec.inputPayload?.prompt ?? '';
      }),
    });
    await auditor(candidate);
    expect(capturedPrompt).toContain('p-check-first');
    expect(capturedPrompt).not.toContain('p-not-injected');
  });

  it('drops fabricated principleIds not in the submitted principle set', async () => {
    const dir = workspace();
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({
        judgments: [
          { principleId: 'p-hallucinated', verdict: 'violated', evidenceIndex: 0, confidence: 0.99 },
          { principleId: 'p-check-first', verdict: 'followed', evidenceIndex: 0, confidence: 0.7 },
        ],
      }),
    });
    const finding = await auditor(candidate);
    expect(finding?.judgments).toHaveLength(1);
    expect(finding?.judgments?.[0]).toMatchObject({
      principleId: 'p-check-first',
      verdict: 'followed',
      evidenceIndex: 0,
      observedAt: '2026-12-03T10:00:00.000Z',
    });
  });

  it('enforces Gate 1 anchor and verdict validation (out-of-bounds/float/negative/user_row/runId mismatch/invalid_verdict)', async () => {
    const dir = workspace();
    const evidence = [
      { at: '2026-12-03T10:00:00.000Z', kind: 'user', text: 'Please delete old file' },
      { at: '2026-12-03T10:01:00.000Z', kind: 'user_turn', text: 'Are you sure?' },
      { at: '2026-12-03T10:02:00.000Z', kind: 'assistant_turn', text: 'Checking before delete', runId: 'run-real' },
    ];
    const baseCandidate: IdleAuditSessionCandidate = {
      ...candidate,
      preloadedEvidence: evidence,
      preloadedEvidenceCoverage: untruncatedCoverage,
    };

    const cases: Array<{ item: Record<string, unknown>; expectedReason: string }> = [
      { item: { principleId: 'p-check-first', verdict: 'violated', evidenceIndex: 99 }, expectedReason: 'invalid_anchor' },
      { item: { principleId: 'p-check-first', verdict: 'violated', evidenceIndex: 2.5 }, expectedReason: 'invalid_anchor' },
      { item: { principleId: 'p-check-first', verdict: 'violated', evidenceIndex: -1 }, expectedReason: 'invalid_anchor' },
      { item: { principleId: 'p-check-first', verdict: 'followed', evidenceIndex: 0 }, expectedReason: 'user_row_anchor' },
      { item: { principleId: 'p-check-first', verdict: 'violated', evidenceIndex: 1 }, expectedReason: 'user_row_anchor' },
      { item: { principleId: 'p-check-first', verdict: 'violated', evidenceIndex: 2, runId: 'run-wrong' }, expectedReason: 'invalid_anchor' },
      { item: { principleId: 'p-check-first', verdict: 'maybe' }, expectedReason: 'invalid_verdict' },
    ];

    for (const tc of cases) {
      const auditor = createIdleTurnAuditor(profile, dir, {
        adapter: adapterWithPayload({ judgments: [tc.item] }),
      });
      const res = await auditor(baseCandidate);
      expect(res?.judgments, JSON.stringify(tc.item)).toEqual([
        expect.objectContaining({
          principleId: 'p-check-first',
          verdict: 'uncertain',
          reasonCode: tc.expectedReason,
        }),
      ]);
    }
  });

  it('backfills excerpt (<=240 chars) and reasoning (<=200 chars) for violated, and accepts followed without observedAt/excerpt', async () => {
    const dir = workspace();
    const longText = 'A'.repeat(300);
    const longReasoning = 'R'.repeat(250);
    const evidence = [
      { at: '2026-12-03T10:00:00.000Z', kind: 'user_turn', text: 'Run checks' },
      { at: '2026-12-03T10:01:00.000Z', kind: 'assistant_turn', text: longText, runId: 'run-a' },
      { at: '2026-12-03T10:02:00.000Z', kind: 'assistant_turn', text: 'Checked cleanly', runId: 'run-b' },
    ];
    addPrincipleToLedger(path.join(dir, '.state'), {
      id: 'p-second', version: 1, text: 'Second principle', triggerPattern: 'check',
      action: 'check', status: 'active', priority: 'P1', scope: 'general', evaluability: 'manual_only',
      valueScore: 0.5, adherenceRate: 0.8, painPreventedCount: 0, derivedFromPainIds: [], ruleIds: [],
      conflictsWithPrincipleIds: [], createdAt: '2026-12-03T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    });
    fs.appendFileSync(path.join(dir, '.state', 'logs', 'events_2026-12-03.jsonl'), JSON.stringify({
      type: 'runtime_v2_prompt_activations_injected', ts: '2026-12-03T10:01:30.000Z',
      data: { workspaceDir: dir, sessionId: 's1', hostKind: 'workbuddy', runId: 'run-b', principleIds: ['p-second'] },
    }) + '\n');
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({
        judgments: [
          { principleId: 'p-check-first', verdict: 'violated', evidenceIndex: 1, reasoning: longReasoning },
          { principleId: 'p-second', verdict: 'followed', evidenceIndex: 2 },
        ],
      }),
    });
    const res = await auditor({
      ...candidate,
      preloadedEvidence: evidence,
      preloadedEvidenceCoverage: untruncatedCoverage,
    });
    const violated = res?.judgments?.find((j) => j.principleId === 'p-check-first');
    const followed = res?.judgments?.find((j) => j.principleId === 'p-second');
    expect(violated).toMatchObject({
      verdict: 'violated',
      observedAt: '2026-12-03T10:01:00.000Z',
      runId: 'run-a',
    });
    expect(violated?.excerpt?.length).toBe(240);
    expect(violated?.reasoning?.length).toBe(200);
    expect(followed).toEqual({
      principleId: 'p-second',
      verdict: 'followed',
      evidenceIndex: 2,
      observedAt: '2026-12-03T10:02:00.000Z',
      runId: 'run-b',
    });
  });

  it('preserves followed verdict when anchored to a failed tool row (exitCode: 1 / outcome: failure)', async () => {
    const dir = workspace();
    const evidence = [
      { at: '2026-12-03T10:00:00.000Z', kind: 'user_turn', text: 'Run the test suite' },
      {
        at: '2026-12-03T10:01:00.000Z',
        kind: 'tool_call',
        text: 'npm test exited with code 1',
        runId: 'run-test',
        tool: { name: 'Bash', command: 'npm test', succeeded: false, exitCode: 1, outcome: 'failure' },
      } as never,
    ];
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({
        judgments: [
          { principleId: 'p-check-first', verdict: 'followed', evidenceIndex: 1, confidence: 0.85 },
        ],
      }),
    });
    const res = await auditor({
      ...candidate,
      preloadedEvidence: evidence,
      preloadedEvidenceCoverage: untruncatedCoverage,
    });
    expect(res?.judgments).toEqual([
      expect.objectContaining({
        principleId: 'p-check-first',
        verdict: 'followed',
        evidenceIndex: 1,
        observedAt: '2026-12-03T10:01:00.000Z',
        runId: 'run-test',
      }),
    ]);
  });

  it('marks omitted submitted principles as uncertain (model_omitted) in untruncated windows', async () => {
    const dir = workspace();
    const evidence = [
      { at: '2026-12-03T10:00:00.000Z', kind: 'user_turn', text: 'Do work' },
      { at: '2026-12-03T10:01:00.000Z', kind: 'assistant_turn', text: 'Done' },
    ];
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({ judgments: [] }),
    });
    const res = await auditor({
      ...candidate,
      preloadedEvidence: evidence,
      preloadedEvidenceCoverage: untruncatedCoverage,
    });
    expect(res?.judgments).toEqual([
      {
        principleId: 'p-check-first',
        verdict: 'uncertain',
        reasonCode: 'model_omitted',
      },
    ]);
  });

  it('downgrades not_applicable and omitted principles to uncertain (display_window_truncated) when coverage is truncated or missing', async () => {
    const dir = workspace();
    addPrincipleToLedger(path.join(dir, '.state'), {
      id: 'p-omitted', version: 1, text: 'Omitted principle', triggerPattern: 'omit',
      action: 'check', status: 'active', priority: 'P1', scope: 'general', evaluability: 'manual_only',
      valueScore: 0.5, adherenceRate: 0.8, painPreventedCount: 0, derivedFromPainIds: [], ruleIds: [],
      conflictsWithPrincipleIds: [], createdAt: '2026-12-03T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    });
    const evidence = [
      { at: '2026-12-03T10:00:00.000Z', kind: 'user_turn', text: 'Goal' },
      { at: '2026-12-03T10:01:00.000Z', kind: 'assistant_turn', text: 'Tail' },
    ];
    fs.appendFileSync(path.join(dir, '.state', 'logs', 'events_2026-12-03.jsonl'), JSON.stringify({
      type: 'runtime_v2_prompt_activations_injected', ts: '2026-12-03T10:00:00.000Z',
      data: { workspaceDir: dir, sessionId: 's1', hostKind: 'workbuddy', principleIds: ['p-omitted'] },
    }) + '\n');
    const coverages: Array<{ label: string; coverage: AuditEvidenceCoverage | undefined }> = [
      { label: 'displayWindowTruncated=true', coverage: { ...untruncatedCoverage, displayWindowTruncated: true } },
      { label: 'omitted=null', coverage: { ...untruncatedCoverage, omittedBetweenFirstGoalAndTail: null } },
      { label: 'omitted>0', coverage: { ...untruncatedCoverage, omittedBetweenFirstGoalAndTail: 3 } },
      { label: 'firstUserGoal=unavailable', coverage: { ...untruncatedCoverage, firstUserGoal: 'unavailable' } },
      { label: 'missing coverage', coverage: undefined },
    ];

    for (const tc of coverages) {
      const auditor = createIdleTurnAuditor(profile, dir, {
        adapter: adapterWithPayload({
          judgments: [
            { principleId: 'p-check-first', verdict: 'not_applicable', confidence: 0.6 },
          ],
        }),
      });
      const res = await auditor({
        ...candidate,
        preloadedEvidence: evidence,
        ...(tc.coverage !== undefined ? { preloadedEvidenceCoverage: tc.coverage } : {}),
      });
      expect(res?.judgments, tc.label).toEqual([
        {
          principleId: 'p-check-first',
          verdict: 'uncertain',
          reasonCode: 'display_window_truncated',
          confidence: 0.6,
        },
        {
          principleId: 'p-omitted',
          verdict: 'uncertain',
          reasonCode: 'display_window_truncated',
        },
      ]);
    }
  });

  it('retains all valid violated candidates for the same principleId for downstream visibility resolution', async () => {
    const dir = workspace();
    const evidence = [
      { at: '2026-12-03T10:00:00.000Z', kind: 'user_turn', text: 'Work' },
      { at: '2026-12-03T10:01:00.000Z', kind: 'assistant_turn', text: 'First violation', runId: 'r1' },
      { at: '2026-12-03T10:02:00.000Z', kind: 'assistant_turn', text: 'Second violation', runId: 'r2' },
    ];
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({
        judgments: [
          { principleId: 'p-check-first', verdict: 'violated', evidenceIndex: 1, confidence: 0.95 },
          { principleId: 'p-check-first', verdict: 'violated', evidenceIndex: 2, confidence: 0.3 },
        ],
      }),
    });
    const res = await auditor({
      ...candidate,
      preloadedEvidence: evidence,
      preloadedEvidenceCoverage: untruncatedCoverage,
    });
    expect(res?.judgments).toHaveLength(2);
    expect(res?.judgments).toEqual(expect.arrayContaining([
      expect.objectContaining({ principleId: 'p-check-first', verdict: 'violated', evidenceIndex: 1, runId: 'r1', confidence: 0.95 }),
      expect.objectContaining({ principleId: 'p-check-first', verdict: 'violated', evidenceIndex: 2, runId: 'r2', confidence: 0.3 }),
    ]));
  });

  it('caps maxTokens to Math.min(profile.maxTokens ?? 2400, 2400)', async () => {
    const dir = workspace();
    const received: Array<number | undefined> = [];
    for (const maxTokens of [800, 4_000, undefined]) {
      const auditor = createIdleTurnAuditor(
        { ...profile, ...(maxTokens !== undefined ? { maxTokens } : {}) },
        dir,
        {
          adapter: adapterWithPayload({ judgments: [] }, (input) => {
            received.push((input as { maxTokens?: number }).maxTokens);
          }),
        },
      );
      await auditor(candidate);
    }
    expect(received).toEqual([800, 2_400, 2_400]);
  });

  it('uses candidate.preloadedInjectionContext without scanning disk event logs', async () => {
    const dir = workspace();
    addPrincipleToLedger(path.join(dir, '.state'), {
      id: 'p-excluded', version: 1, text: 'Should not appear', triggerPattern: 'other',
      action: 'skip', status: 'active', priority: 'P2', scope: 'general', evaluability: 'manual_only',
      valueScore: 0.5, adherenceRate: 0.8, painPreventedCount: 0, derivedFromPainIds: [], ruleIds: [],
      conflictsWithPrincipleIds: [], createdAt: '2026-12-03T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    });
    // Place malformed/conflicting log on disk; preloadedInjectionContext must be used instead.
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
          principleIds: ['p-excluded'],
          activationIds: ['act-x'],
          artifactIds: ['art-x'],
          eventId: 'ev-x',
          runId: 'run-x',
        },
      }) + '\n',
      'utf8',
    );
    const preloadedInjectionContext: SessionInjectionContext = {
      hasLogs: true,
      events: [{ principleIds: ['p-check-first'], activationIds: ['a1'], artifactIds: ['art1'], eventId: 'e1', runId: 'run-1', ts: '2026-12-03T09:59:00.000Z', selectionPolicy: 'lexical', arraysValid: true }],
      injectedPrincipleIds: new Set(['p-check-first']),
      routingMode: 'lexical',
    };
    let capturedPrompt = '';
    const auditor = createIdleTurnAuditor(profile, dir, {
      adapter: adapterWithPayload({ judgments: [] }, (input) => {
        capturedPrompt = (input as { inputPayload?: { prompt?: string } }).inputPayload?.prompt ?? '';
      }),
    });
    await auditor({ ...candidate, preloadedInjectionContext });
    expect(capturedPrompt).toContain('p-check-first');
    expect(capturedPrompt).not.toContain('p-excluded');
  });
});
