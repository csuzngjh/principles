import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RuleContextV2 } from '@principles/core/runtime';
import { CODEX_TOOL_SEMANTICS } from '../../../codex-adapter/src/tool-semantics.js';
import { WORKBUDDY_TOOL_SEMANTICS } from '../../../workbuddy-adapter/src/tool-semantics.js';
import {
  FIXTURE_DIR,
  assertEvidenceExpectations,
  createHostFixtureRuleContextProvider,
  insertRowsIntoTrajectoryDb,
  materializeFixturePathsForPlatform,
  projectedRows,
  scanAssembledContext,
  type GoldenFixture,
} from './harness.js';
import {
  assessEpistemicPriorRead,
  captureProductionGateBoundary,
  type CapturedProductionGateBoundary,
  classifyInputDifferences,
  compareCapturedProductionWithReplay,
  buildReplayBoundaryInput,
  diffJsonValues,
  formatDifferences,
  isNondecreasing,
  summarizeEvidenceFidelityEpistemicLabels,
  visibleSequenceIds,
} from './parity.js';

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)); }
function loadFixtures(): GoldenFixture[] {
  return fs.readdirSync(FIXTURE_DIR)
    .filter((name) => name.endsWith('.json') && name !== 'manifest.json')
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8')));
}
const allFixtures = loadFixtures();
const fixtures = allFixtures.filter((fixture) => fixture.hostShape.host !== 'openclaw');
const temporaryDirs: string[] = [];

function materialize(fixture: GoldenFixture): GoldenFixture {
  const copy = materializeFixturePathsForPlatform(fixture);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `pd-cae-parity-${fixture.fixtureId}-`));
  temporaryDirs.push(workspace);
  copy.currentCall.currentInvocation.workspaceDir = workspace;
  insertRowsIntoTrajectoryDb(workspace, projectedRows(copy));
  return copy;
}

function semanticsFor(fixture: GoldenFixture) {
  return fixture.hostShape.host === 'codex' ? CODEX_TOOL_SEMANTICS : WORKBUDDY_TOOL_SEMANTICS;
}

function expectProbeCarrierUnavailableSuspension(captured: CapturedProductionGateBoundary, context: RuleContextV2): void {
  const preciseReason = typeof context.history.unavailableReason === 'string' && context.history.unavailableReason.length > 0
    ? `:${context.history.unavailableReason}`
    : '';
  const reasonPrefix = `rule_context_v2_unavailable: history_unavailable${preciseReason} (activation=`;
  expect((captured.gateResult.warnings ?? []).some((warning) => warning.startsWith(reasonPrefix))).toBe(true);
  expect(captured.gateResult.metadata?.evaluatedLiveRules).toBe(0);
  const faults = captured.gateResult.metadata?.evaluationFaults;
  expect(Array.isArray(faults)).toBe(true);
  expect((faults as Array<Record<string, unknown>>).some((fault) => fault.kind === 'skipped'
    && typeof fault.reason === 'string'
    && fault.reason.startsWith(reasonPrefix))).toBe(true);
}

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('PRI-1311 production assembly parity — Codex/WorkBuddy', () => {
  it('loads the complete checked-in host-runtime fixture subset without copying it', () => {
    expect(fixtures.length).toBe(17);
    expect(fixtures.filter((fixture) => fixture.evaluationMode === 'evidence-fidelity').length).toBe(9);
    expect(fixtures.filter((fixture) => fixture.evaluationMode === 'rule-logic-isolated').length).toBe(8);
    expect(new Set(fixtures.map((fixture) => fixture.hostShape.host))).toEqual(new Set(['codex', 'workbuddy']));
  });

  it.each(fixtures.map((fixture) => [fixture.fixtureId, fixture] as const))('captures the real production gate input and compares canonical replay input for %s', async (_id, source) => {
    const fixture = materialize(source);
    const semantics = semanticsFor(fixture);
    const provider = createHostFixtureRuleContextProvider(fixture);
    const captured = await captureProductionGateBoundary(fixture, semantics, provider);

    expect(captured.providerRequests.length).toBe(1);
    expect(captured.providerContexts.length).toBe(1);
    const context = captured.providerContexts[0] as RuleContextV2;
    expect(scanAssembledContext(context)).toEqual([]);
    assertEvidenceExpectations(fixture, context, context.history.status === 'unavailable' ? context.history.unavailableReason ?? null : null);

    const projectedIds = new Set(projectedRows(fixture).map((row) => Number(row.id)));
    for (const sequenceId of visibleSequenceIds(context)) expect(projectedIds.has(sequenceId)).toBe(true);
    expect(isNondecreasing(visibleSequenceIds(context))).toBe(true);

    const epistemic = assessEpistemicPriorRead(fixture, context);
    expect(epistemic).not.toBe('unexpected-mismatch');
    if (fixture.evaluationMode === 'evidence-fidelity') expect(epistemic).not.toBe('not-expressible');
    if (fixture.expectations.evidence.epistemicPriorReadOfTarget === 'unknown' && context.facts.priorReadOfTarget === 'no') {
      expect(fixture.expectations.evidence.assembledPriorReadOfTarget).toBe('no');
      expect(['cae1a-f09-synthetic-apply-patch', 'cae1a-f10-cross-codex-foreign-visible']).toContain(fixture.fixtureId);
    }

    const oracleReplayInput = buildReplayBoundaryInput(fixture, clone(context), semantics);
    expect(captured.providerRequests[0].targetEvidence).toBe(oracleReplayInput.action.targetEvidence);
    const assemblyExpectation = fixture.assembly.assemblyExpectation;
    if (assemblyExpectation?.currentCanonicalKind !== undefined) expect(oracleReplayInput.action.canonicalKind).toBe(assemblyExpectation.currentCanonicalKind);
    if (assemblyExpectation?.currentNormalizedPath !== undefined) expect(oracleReplayInput.action.normalizedPath).toBe(assemblyExpectation.currentNormalizedPath);

    if (context.history.status === 'unavailable') {
      // For this generic context-v2 probe carrier (no design-gate-only fact
      // exception), production does not dispatch any input to the rule
      // implementation runtime. The gate may still construct its internal
      // hostInput object, so the parity boundary is dispatch, not construction.
      // The replay seam still constructs a synthetic input if handed that
      // context, making full-input parity NOT_COMPARABLE here.
      expect(captured.input).toBeUndefined();
      expectProbeCarrierUnavailableSuspension(captured, context);
      expect(formatDifferences(diffJsonValues(context, oracleReplayInput.context))).toBe('');
      expect(oracleReplayInput.action.normalizedPath).toBe(captured.providerRequests[0].targetPath);
      return;
    }

    expect(captured.input).toBeDefined();
    const productionInput = captured.input!;
    expect(formatDifferences(diffJsonValues(context, productionInput.context))).toBe('');
    const parity = compareCapturedProductionWithReplay(fixture, productionInput, semantics);
    expect(parity.productionValidationErrors).toEqual([]);
    expect(parity.replayValidationErrors).toEqual([]);
    expect(formatDifferences(parity.contextDifferences)).toBe('');
    expect(formatDifferences(parity.actionDifferences)).toBe('');

    expect(productionInput.action.canonicalKind).toBe(oracleReplayInput.action.canonicalKind);
    expect(productionInput.action.normalizedPath).toBe(oracleReplayInput.action.normalizedPath);

    const inputClassification = classifyInputDifferences(fixture, parity.inputDifferences);
    expect(formatDifferences(inputClassification.unexpectedDifferences)).toBe('');
    // The canonical GoldenTrace schema cannot carry production session identity;
    // the comparator must expose rather than hide that contract limitation.
    expect(inputClassification.missingExpectedPaths).toEqual([]);
    expect(inputClassification.expectedHostOrContractDifferences.map((difference) => difference.path)).toEqual(['$.session.sessionId']);
    const sessionDiff = inputClassification.expectedHostOrContractDifferences[0];
    expect(sessionDiff.production).toBe(fixture.currentCall.invocationInput.sessionId ?? 's1');
    expect(sessionDiff.replay).toBe('<missing>');
  });

  it('negative control: the comparator detects semantic drift rather than comparing object identity', async () => {
    const productionUndefined = diffJsonValues({ a: undefined }, {});
    expect(productionUndefined).toEqual([{ path: '$.a', production: '<undefined>', replay: '<missing>' }]);
    const replayUndefined = diffJsonValues({}, { a: undefined });
    expect(replayUndefined).toEqual([{ path: '$.a', production: '<missing>', replay: '<undefined>' }]);

    const source = fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f02-verify-evidence-wb')!;
    const fixture = materialize(source);
    const provider = createHostFixtureRuleContextProvider(fixture);
    const captured = await captureProductionGateBoundary(fixture, semanticsFor(fixture), provider);
    const context = captured.providerContexts[0] as RuleContextV2;

    const drifted = clone(context);
    drifted.facts.priorReadOfTarget = drifted.facts.priorReadOfTarget === 'yes' ? 'no' : 'yes';
    expect(diffJsonValues(context, drifted).some((difference) => difference.path === '$.facts.priorReadOfTarget')).toBe(true);

    if (context.history.calls.length > 0) {
      const outcomeDrift = clone(context);
      outcomeDrift.history.calls[0].outcome = outcomeDrift.history.calls[0].outcome === 'success' ? 'failure' : 'success';
      expect(diffJsonValues(context, outcomeDrift).some((difference) => difference.path.includes('.outcome'))).toBe(true);
    }

    expect(captured.input).toBeDefined();
    const replayInput = buildReplayBoundaryInput(fixture, clone(context), semanticsFor(fixture));
    const driftedReplayInput = clone(replayInput);
    driftedReplayInput.context!.facts.priorReadOfTarget = driftedReplayInput.context!.facts.priorReadOfTarget === 'yes' ? 'no' : 'yes';
    const endToEndDiffs = diffJsonValues(captured.input, driftedReplayInput);
    expect(endToEndDiffs.some((difference) => difference.path === '$.context.facts.priorReadOfTarget')).toBe(true);
    expect(classifyInputDifferences(fixture, endToEndDiffs).unexpectedDifferences.some((difference) => difference.path === '$.context.facts.priorReadOfTarget')).toBe(true);
  });

  it('keeps production evidence parity statistics separate from rule-logic-isolated fixtures', () => {
    const evidence = fixtures.filter((fixture) => fixture.evaluationMode === 'evidence-fidelity');
    const isolated = fixtures.filter((fixture) => fixture.evaluationMode === 'rule-logic-isolated');
    expect(evidence.length).toBe(9);
    expect(isolated.length).toBe(8);
    expect(isolated.every((fixture) => Array.isArray(fixture.assumptionGrants) && fixture.assumptionGrants.length > 0)).toBe(true);
    expect(evidence.every((fixture) => fixture.assumptionGrants === undefined)).toBe(true);

    const allIsolated = allFixtures.filter((fixture) => fixture.evaluationMode === 'rule-logic-isolated');
    expect(allFixtures.length).toBe(24);
    expect(allIsolated.length).toBe(10);
    expect(summarizeEvidenceFidelityEpistemicLabels(allFixtures)).toEqual({
      total: 14,
      missingLabels: 0,
      supported: 13,
      knownProductionLimitation: 1,
      unexpectedOraclePairs: 0,
    });
    // The rule-logic population is deliberately absent from the 14/13/1 counts:
    // adding it would make the total 24 and invalidate this assertion.
    expect(summarizeEvidenceFidelityEpistemicLabels(allIsolated).total).toBe(0);
  });
});
