import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProductionGateDeps } from '@principles/core/runtime';
import { TrajectoryDatabase } from '../../src/core/trajectory.js';
import { buildProductionRuleContext } from '../../src/core/rule-context-assembler.js';
import { OPENCLAW_TOOL_SEMANTICS } from '../../src/constants/tool-semantics.js';
import {
  FIXTURE_DIR,
  assertEvidenceExpectations,
  assertProbeDecision,
  boundProbe,
  buildProbeInput,
  deriveAction,
  evaluateProbe,
  executeProductionGateDecision,
  insertRowsIntoTrajectoryDb,
  projectedRows,
  scanAssembledContext,
  validateFixtureEnvelope,
  type GoldenFixture,
} from '../../../host-runtime/tests/golden-trajectory/harness.js';

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)); }
const fixtures = fs.readdirSync(FIXTURE_DIR)
  .filter((name) => name.endsWith('.json') && name !== 'manifest.json')
  .map((name) => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8')) as GoldenFixture)
  .filter((fixture) => fixture.hostShape.host === 'openclaw');
const temporaryDirs: string[] = [];
const databases: TrajectoryDatabase[] = [];

function materialize(fixture: GoldenFixture): { fixture: GoldenFixture; db: TrajectoryDatabase } {
  const copy = clone(fixture);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `pd-cae-oc-${fixture.fixtureId}-`));
  temporaryDirs.push(workspace);
  copy.currentCall.currentInvocation.workspaceDir = workspace;
  // Test-only decision-time snapshot construction: only rows visible before
  // cutoff are inserted. The read itself below is the real production reader.
  insertRowsIntoTrajectoryDb(workspace, projectedRows(copy));
  const db = new TrajectoryDatabase({ workspaceDir: workspace });
  databases.push(db);
  return { fixture: copy, db };
}

function assemble(fixture: GoldenFixture) {
  const materialized = materialize(fixture);
  const action = deriveAction(materialized.fixture.currentCall.invocationInput, OPENCLAW_TOOL_SEMANTICS);
  const context = buildProductionRuleContext(
    materialized.fixture.currentCall.invocationInput.sessionId ?? 's1',
    action.normalizedPath,
    materialized.db,
    '/repo',
    materialized.fixture.hostShape.windowSize,
    action.targetEvidence,
  );
  return { ...materialized, action, context };
}

afterEach(() => {
  for (const db of databases.splice(0)) {
    try { db.dispose(); } catch { /* already closed */ }
  }
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('PRI-1310 OpenClaw Golden Trace production-boundary assembly', () => {
  it('has OpenClaw fixture coverage and valid envelopes', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(7);
    for (const fixture of fixtures) expect(validateFixtureEnvelope(fixture), fixture.fixtureId).toEqual([]);
  });

  it.each(fixtures.map((fixture) => [fixture.fixtureId, fixture] as const))('uses real TrajectoryDatabase reader for %s and matches evidence expectations', (_id, source) => {
    const { fixture, action, context } = assemble(source);
    expect(scanAssembledContext(context)).toEqual([]);
    assertEvidenceExpectations(fixture, context, context.history.status === 'unavailable' ? context.history.unavailableReason ?? null : null);
    if (source.fixtureId === 'cae1a-f08-openclaw-truncated-pseudo-no') {
      expect(context.history.truncated).toBe(true);
      expect(context.history.calls.length).toBe(20);
      expect(context.history.calls.some((call) => call.normalizedPath === '/repo/src/d.ts' && call.canonicalKind === 'read')).toBe(false);
    }
    expect(action.canonicalKind).toBe('write');
  });

  it('is deterministic across repeated real-reader assembly', () => {
    const source = fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f08-openclaw-true-target-read')!;
    const first = assemble(source);
    first.db.dispose();
    const second = assemble(source);
    expect(JSON.stringify(second.context)).toBe(JSON.stringify(first.context));
  });

  it.each(fixtures.filter((fixture) => fixture.evaluationMode === 'rule-logic-isolated').map((fixture) => [fixture.fixtureId, fixture] as const))('executes bound isolated probe for %s', async (_id, source) => {
    const { fixture, action, context } = assemble(source);
    expect(context.history.status).toBe('available');
    const probe = boundProbe(fixture);
    const probeInput = buildProbeInput(fixture, action, context);
    const expected = fixture.expectations.decision.goldenTraceMapping?.expectedDecision;
    if ((expected === 'allow' || expected === 'block') && fixture.expectations.decision.goldenTraceMapping) {
      const replay = createProductionGateDeps().evaluateInSandbox(probe.implementationCode, {
        traceId: fixture.fixtureId,
        version: 1,
        createdAt: '2026-11-29T00:00:00.000Z',
        cases: [{
          caseId: fixture.fixtureId,
          kind: fixture.expectations.decision.goldenTraceMapping?.kind,
          toolName: fixture.currentCall.invocationInput.toolName,
          params: fixture.currentCall.invocationInput.params,
          expectedDecision: expected,
          ruleContext: probeInput.context,
        }],
      }, { projectDir: '/repo', toolSemantics: OPENCLAW_TOOL_SEMANTICS });
      expect(replay.failedCases).toEqual([]);
      expect(replay.success).toBe(true);
    }
    const result = evaluateProbe(probe.implementationCode, probeInput);
    assertProbeDecision(fixture, result);
    if (fixture.fixtureId.startsWith('cae1a-f12-')) {
      const gateResult = await executeProductionGateDecision(fixture, probeInput.context, OPENCLAW_TOOL_SEMANTICS);
      expect(gateResult.decision).toBe(fixture.expectations.decision.gateDecision);
      expect(gateResult.metadata?.['ruleDecision']).toBe(result.decision);
    }
  });
});
