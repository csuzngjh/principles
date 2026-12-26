import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import {
  applyTrajectorySchemaBase, computeArtifactDigest, createRuntimeStateHandle, sourceRuleOwnerReview, SqliteApprovalQueueStore,
} from '@principles/core/runtime';
import { buildForwardObservationRealAuthorization } from '@principles/core/runtime/forward-observation-scope';
import { SqliteModeDeclarationStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { recordCodexIngestionConsent } from '../src/codex-ingestion-consent.js';
import { saveHostToolDeclaration } from '../src/host-tool-declaration.js';
import { createProductionHostRuntime } from '../src/index.js';
import { createWorkspaceSourceRuleEvidence } from '../src/workspace-source-rule-evidence.js';

const hostKind = 'codex' as const;
const clockStart = Date.parse('2026-12-17T20:00:00.000Z');
const stamp = (offset: number) => new Date(clockStart + offset).toISOString();
const ownerId = 'synthetic-frozen-geometry-owner';

it('rechecks frozen evidence after 200 same-session calls without ignoring lost history or changed authority', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'pd-frozen-rule-evidence-'));
  const handle = await createRuntimeStateHandle({ workspaceDir });
  const state = handle.stateManager;
  try {
    const stateDir = join(workspaceDir, '.state');
    mkdirSync(stateDir, { recursive: true });
    // Exercise the existing real-pilot schema in an isolated synthetic workspace.
    const authorize = (decisionId: string) => writeFileSync(join(stateDir, 'forward-observation-authorization.json'),
      JSON.stringify(buildForwardObservationRealAuthorization({ workspaceDir, decisionId, hostKinds: [hostKind],
        purpose: 'pd_source_rule_independent_quality', effectiveAt: stamp(-60_000), expiresAt: '2099-01-01T00:00:00.000Z' })));
    authorize('synthetic-current-decision');
    expect(recordCodexIngestionConsent(workspaceDir, { decision: 'granted', decidedAt: stamp(0), decidedVia: 'pd_console' })).toMatchObject({ ok: true });
    expect(saveHostToolDeclaration(workspaceDir, { version: 1, hostKind, declaredAt: stamp(0),
      mappings: [{ rawToolName: 'edit', canonicalKind: 'write' }] })).toMatchObject({ ok: true });
    const principleId = 'a0000000-0000-4000-8000-000000000001';
    const text = 'If this write leaves at least 2 distinct PD-recorded file targets, even on a reused target, this session must already have an impact investigation record before writing.';
    const trigger = 'Multiple recorded file targets';
    const action = 'Record the impact investigation first';
    addPrincipleToLedger(stateDir, { id: principleId, version: 1, text, triggerPattern: trigger, action,
      status: 'candidate', priority: 'P1', scope: 'general', evaluability: 'deterministic',
      valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [],
      ruleIds: [], conflictsWithPrincipleIds: [], createdAt: stamp(0), updatedAt: stamp(0) });
    await state.createTask({ taskId: 'reviewed-prompt-task', taskKind: 'scribe', status: 'succeeded', attemptCount: 1, maxAttempts: 3 });
    await state.piArtifactStore.upsertArtifact({ artifactId: 'reviewed-prompt', artifactKind: 'principle', sourceTaskId: 'reviewed-prompt-task',
      sourcePrincipleId: principleId, lineageArtifactIds: [], validationStatus: 'validated', contentJson: JSON.stringify({ text }),
      createdAt: stamp(0), updatedAt: stamp(0) });
    const artifact = await state.piArtifactStore.getArtifactById('reviewed-prompt');
    if (!artifact) throw new Error('Synthetic reviewed artifact was not persisted');
    const approval = new SqliteApprovalQueueStore(state.connection);
    const requested = await approval.enqueue({ artifactId: artifact.artifactId, channel: 'prompt', riskLevel: 'low' }, stamp(0));
    expect(await approval.approve(requested.approvalId, ownerId)).toMatchObject({ ok: true });
    expect(sourceRuleOwnerReview.captureExplicitPromptReview({ connection: state.connection, approvalId: requested.approvalId,
      authenticatedOwnerId: ownerId, reviewedArtifactDigest: computeArtifactDigest(artifact) })).toBe(true);

    const setupTrajectory = new Database(resolveTrajectoryDbPath(workspaceDir));
    try { applyTrajectorySchemaBase(setupTrajectory); }
    finally { setupTrajectory.close(); }
    const runtime = createProductionHostRuntime({ hostKind, projectDir: workspaceDir });
    const record = async (sessionId: string, ordinal: number, when: number) => {
      const toolCallId = sessionId + '-' + ordinal;
      const context = { workspaceDir, sessionId, turnId: 'turn-' + toolCallId, toolCallId, toolName: 'edit',
        toolInput: { file_path: 'synthetic/' + toolCallId + '.ts' } };
      vi.setSystemTime(new Date(stamp(when)));
      await runtime.dispatch({ kind: 'before_tool_call', context, rawPayload: { fixture: true }, source: 'codex:pre_tool_use' });
      vi.setSystemTime(new Date(stamp(when + 100)));
      const receipt = await runtime.dispatch({ kind: 'after_tool_call', context: { ...context, toolOutput: { result: { exitCode: 0 }, durationMs: 100 } },
        rawPayload: { fixture: true }, source: 'codex:post_tool_use' });
      expect(receipt.metadata, JSON.stringify(receipt.metadata)).toMatchObject({ outcome: 'success' });
      vi.useRealTimers();
    };
    await record('source', 1, 1000);
    await record('positive', 1, 10_000);
    await record('positive', 2, 11_000);
    await record('negative', 1, 12_000);
    await record('complete', 1, 13_000);
    expect(new SqliteModeDeclarationStore(state.connection).declare({ hostKind, projectWorkspacePath: workspaceDir, hostSessionId: 'complete',
      declaration: { version: 2, mode: 'fixture review', situation: { class: 'substantial', reason: 'Independently review the fixture.' },
        acts: { investigate: { findings: [{ fact: 'The two targets are distinct.', evidence: 'Compared the fixture files.', verified: true }],
          existing: [], affected: [] } },
        decisionBasis: { principles: [], rationale: 'Independently reviewed the fixture files before proceeding.' } }, now: new Date(stamp(13_800)) }).recordKind).toBe('declaration');
    await record('complete', 2, 14_000);

    const trajectory = new Database(resolveTrajectoryDbPath(workspaceDir));
    try {
      const sourceId: unknown = trajectory.prepare("SELECT id FROM tool_calls WHERE tool_use_id='source-1' AND host_kind='codex'").pluck().get();
      if (typeof sourceId !== 'number') throw new Error('Synthetic source tool call was not persisted');
      // These digests represent the caller's already verified input contract.
      // This suite tests the native reader; the original Worker/Owner regression
      // separately drives the actual association, pending queue and approval.
      const binding = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const args = { workspaceDir, sourceDigest: binding('source'), principleId, principleVersion: 1,
        principleDigest: binding([principleId, 1, text, trigger, action]), artifactDigest: binding('draft'),
        allowedHosts: [hostKind], sourceEvidenceRefs: ['tool_call:' + sourceId], generationSessionDigests: [binding('unused-generation-session')] };
      const reader = createWorkspaceSourceRuleEvidence(workspaceDir, state.connection);
      const initial = reader.read(args);
      if (!initial) throw new Error('The actual reader did not find the three independent fixture cases');
      const caseOccurrenceIds = initial.cases.map(sample => sample.nativeOccurrenceId);
      expect(caseOccurrenceIds).toHaveLength(3);
      for (let ordinal = 3; ordinal <= 201; ordinal++) {
        await record('positive', ordinal, 30_000 + ordinal * 200);
      }
      expect(trajectory.prepare("SELECT COUNT(*) FROM observation_opportunities WHERE host_session_id='positive' AND correlation_status='linked_exact'").pluck().get()).toBe(201);
      const frozen = { ...args, caseOccurrenceIds };
      expect(reader.read(frozen)).toEqual(initial);
      const beforeTrigger = "FROM environment_snapshots WHERE capture_kind='before_tool_call' AND opportunity_id=(SELECT opportunity_id FROM observation_opportunities WHERE native_tool_call_id='positive-1')";
      trajectory.exec("CREATE TEMP TABLE fixture_known_pre AS SELECT * " + beforeTrigger);
      expect(trajectory.prepare('DELETE ' + beforeTrigger).run().changes).toBe(1);
      expect(reader.read(frozen)).toBeNull();
      trajectory.exec('INSERT INTO environment_snapshots SELECT * FROM fixture_known_pre');
      expect(reader.read(frozen)).toEqual(initial);
      // Matching persisted bytes do not turn a non-TEXT turn identity into a native interval.
      const setToolTurn = trajectory.prepare("UPDATE tool_calls SET turn_id=? WHERE host_kind='codex' AND tool_use_id='positive-1'");
      const setPreTurn = trajectory.prepare("UPDATE observation_opportunities SET turn_id=? WHERE host_kind='codex' AND native_tool_call_id='positive-1'");
      const malformedTurn = Buffer.from('turn-positive-1');
      expect(setToolTurn.run(malformedTurn).changes).toBe(1);
      expect(setPreTurn.run(malformedTurn).changes).toBe(1);
      expect.soft(reader.read(frozen), 'a retained interval with a non-TEXT native turn must fail closed').toBeNull();
      expect(setToolTurn.run('turn-positive-1').changes).toBe(1);
      expect(setPreTurn.run('turn-positive-1').changes).toBe(1);
      expect(reader.read(frozen)).toEqual(initial);
      // The lookup of the source row must keep the old replay decoder's type protections.
      const changeSource = trajectory.prepare('UPDATE tool_calls SET params_json=? WHERE id=?');
      const sourceParams: unknown = trajectory.prepare('SELECT params_json FROM tool_calls WHERE id=?').pluck().get(sourceId);
      if (typeof sourceParams !== 'string') throw new Error('Synthetic source did not have TEXT params');
      changeSource.run(Buffer.from(sourceParams), sourceId);
      expect.soft(reader.read(frozen), 'a BLOB source is not a readable replay row').toBeNull();
      changeSource.run(sourceParams, sourceId);
      expect(reader.read(frozen)).toEqual(initial);
      // Test-authorized virtual clocks: the pair is well-formed and in the
      // grant, but has not occurred at the reader's trusted local clock.
      await record('positive', 202, 120_000);
      vi.setSystemTime(new Date(stamp(90_000)));
      expect.soft(reader.read(frozen), 'event beyond the trusted read clock is unproved').toBeNull();
      vi.setSystemTime(new Date(stamp(121_000)));
      expect(reader.read(frozen)).toEqual(initial);
      authorize('synthetic-rotated-decision');
      expect(reader.read(frozen)).toBeNull();
    } finally {
      trajectory.close();
    }
  } finally {
    vi.useRealTimers();
    await handle.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  }
}, 60_000);
