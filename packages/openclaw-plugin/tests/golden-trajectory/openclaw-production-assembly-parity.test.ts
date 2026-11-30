import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import type { RuleContextV2 } from '@principles/core/runtime';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { buildOpenClawRuleInputEnrichment, buildRuleContextIfEnabled } from '../../src/hooks/gate.js';
import { OPENCLAW_TOOL_SEMANTICS } from '../../src/constants/tool-semantics.js';
import {
  FIXTURE_DIR,
  assertEvidenceExpectations,
  deriveAction,
  insertRowsIntoTrajectoryDb,
  projectedRows,
  scanAssembledContext,
  type GoldenFixture,
} from '../../../host-runtime/tests/golden-trajectory/harness.js';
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
} from '../../../host-runtime/tests/golden-trajectory/parity.js';

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)); }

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

const allFixtures = fs.readdirSync(FIXTURE_DIR)
  .filter((name) => name.endsWith('.json') && name !== 'manifest.json')
  .sort()
  .map((name) => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8')) as GoldenFixture);
const fixtures = allFixtures.filter((fixture) => fixture.hostShape.host === 'openclaw');
const temporaryDirs: string[] = [];

function writeOpenClawConfig(workspace: string): void {
  const configDir = path.join(workspace, '.pd');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.yaml'), yaml.dump({
    version: 1,
    features: {
      prompt: { category: 'core', enabled: true },
      code_tool_hook: { category: 'core', enabled: true },
      defer_archive: { category: 'core', enabled: true },
      rulecode_context_v2: { category: 'quiet', enabled: true },
    },
    runtimeProfiles: { 'openclaw.default': { type: 'openclaw', source: 'default' } },
    internalAgents: { defaultRuntime: 'openclaw.default', agents: { diagnostician: { enabled: true } } },
    ui: { diagnostics: { mode: 'simple' } },
  }), 'utf8');
}

const PATH_PARAMETER_KEYS = new Set(['file_path', 'filePath', 'path', 'target_path', 'targetPath', 'project_dir', 'projectDir', 'cwd', 'workdir']);

function rebaseProjectPathString(value: string, workspace: string): string {
  if (value === '/repo') return workspace;
  if (value.startsWith('/repo/')) return `${workspace}/${value.slice('/repo/'.length)}`;
  return value;
}

function rebaseProjectPaths(value: unknown, workspace: string): unknown {
  if (Array.isArray(value)) return value.map((item) => rebaseProjectPaths(item, workspace));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key,
      PATH_PARAMETER_KEYS.has(key) && typeof child === 'string'
        ? rebaseProjectPathString(child, workspace)
        : rebaseProjectPaths(child, workspace),
    ]));
  }
  return value;
}

function materialize(fixture: GoldenFixture): GoldenFixture {
  const copy = clone(fixture);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `pd-cae-oc-parity-${fixture.fixtureId}-`));
  temporaryDirs.push(workspace);
  copy.currentCall.currentInvocation.workspaceDir = workspace;
  // OpenClaw production couples projectDir to workspaceDir. The temporary
  // workspace is therefore the isolated stand-in for the fixture's logical
  // `/repo` project root; rebase only the system-visible invocation paths.
  // Stored row params are already production-sanitized project-relative rows
  // and oracle metadata is intentionally not rewritten.
  copy.currentCall.invocationInput.projectDir = workspace;
  copy.currentCall.invocationInput.params = rebaseProjectPaths(copy.currentCall.invocationInput.params, workspace) as Record<string, unknown>;
  insertRowsIntoTrajectoryDb(workspace, projectedRows(copy));
  writeOpenClawConfig(workspace);
  return copy;
}

afterEach(() => {
  WorkspaceContext.clearCache();
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('PRI-1311 production assembly parity — OpenClaw', () => {
  it('negative control: path rebasing does not rewrite ordinary content or text', () => {
    const output = rebaseProjectPaths({
      file_path: '/repo/src/x.ts',
      content: '/repo/this-is-file-content-not-a-path',
      nested: {
        file_path: '/repo/nested.ts',
        text: '/repo/this-is-text-not-a-path',
      },
    }, '/tmp/pd-test-workspace') as Record<string, unknown>;
    expect(output.file_path).toBe('/tmp/pd-test-workspace/src/x.ts');
    expect(output.content).toBe('/repo/this-is-file-content-not-a-path');
    expect((output.nested as Record<string, unknown>).file_path).toBe('/tmp/pd-test-workspace/nested.ts');
    expect((output.nested as Record<string, unknown>).text).toBe('/repo/this-is-text-not-a-path');
  });

  it('loads the complete checked-in OpenClaw fixture subset without copying it', () => {
    expect(fixtures.length).toBe(7);
    expect(fixtures.filter((fixture) => fixture.evaluationMode === 'evidence-fidelity').length).toBe(5);
    expect(fixtures.filter((fixture) => fixture.evaluationMode === 'rule-logic-isolated').length).toBe(2);
  });

  it.each(fixtures.map((fixture) => [fixture.fixtureId, fixture] as const))('captures the real production gate input and compares canonical replay input for %s', async (_id, source) => {
    const fixture = materialize(source);
    const invocation = fixture.currentCall.invocationInput;
    const captured = await captureProductionGateBoundary(
      fixture,
      OPENCLAW_TOOL_SEMANTICS,
      // SAME provider function as src/index.ts; the OpenClaw adapter only
      // rebinds the native hook event/context before calling it.
      (request) => buildRuleContextIfEnabled(
        WorkspaceContext.fromHookContext({ workspaceDir: request.workspaceDir, sessionId: request.sessionId }),
        request.targetPath,
        request.sessionId,
        undefined,
        request.targetEvidence,
      ),
      // SAME enrichment function as production; the adapter supplies the native
      // before_tool_call event, represented here by the fixture invocation.
      () => buildOpenClawRuleInputEnrichment({ toolName: invocation.toolName, params: invocation.params, sessionId: invocation.sessionId ?? 's1' }),
    );

    expect(captured.providerRequests.length).toBe(1);
    expect(captured.providerRequests[0].targetEvidence).toBe(deriveAction(invocation, OPENCLAW_TOOL_SEMANTICS).targetEvidence);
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
      expect(['cae1a-f07-openclaw-dedupe-collapse', 'cae1a-f08-openclaw-execute-pseudo-no', 'cae1a-f08-openclaw-truncated-pseudo-no']).toContain(fixture.fixtureId);
    }

    const oracleReplayInput = buildReplayBoundaryInput(fixture, clone(context), OPENCLAW_TOOL_SEMANTICS);
    const assemblyExpectation = fixture.assembly.assemblyExpectation;
    if (assemblyExpectation?.currentCanonicalKind !== undefined) expect(oracleReplayInput.action.canonicalKind).toBe(assemblyExpectation.currentCanonicalKind);
    if (assemblyExpectation?.currentNormalizedPath !== undefined) expect(oracleReplayInput.action.normalizedPath).toBe(assemblyExpectation.currentNormalizedPath);

    if (context.history.status === 'unavailable') {
      // Generic context-v2 probe carrier scope: no input reaches the rule
      // implementation runtime. The production gate may still construct its
      // internal hostInput, so this branch verifies dispatch suspension rather
      // than claiming non-construction.
      expect(captured.input).toBeUndefined();
      expectProbeCarrierUnavailableSuspension(captured, context);
      expect(formatDifferences(diffJsonValues(context, oracleReplayInput.context))).toBe('');
      expect(oracleReplayInput.action.normalizedPath).toBe(captured.providerRequests[0].targetPath);
      return;
    }

    expect(captured.input).toBeDefined();
    const productionInput = captured.input!;
    expect(formatDifferences(diffJsonValues(context, productionInput.context))).toBe('');
    const parity = compareCapturedProductionWithReplay(fixture, productionInput, OPENCLAW_TOOL_SEMANTICS);
    expect(parity.productionValidationErrors).toEqual([]);
    expect(parity.replayValidationErrors).toEqual([]);
    expect(formatDifferences(parity.contextDifferences)).toBe('');
    expect(formatDifferences(parity.actionDifferences)).toBe('');

    expect(productionInput.action.canonicalKind).toBe(oracleReplayInput.action.canonicalKind);
    expect(productionInput.action.normalizedPath).toBe(oracleReplayInput.action.normalizedPath);

    const inputClassification = classifyInputDifferences(fixture, parity.inputDifferences);
    expect(formatDifferences(inputClassification.unexpectedDifferences)).toBe('');
    expect(inputClassification.missingExpectedPaths).toEqual([]);
    expect(inputClassification.expectedHostOrContractDifferences.map((difference) => difference.path).sort()).toEqual(['$.evolution.epTier', '$.session.sessionId']);
    // Host enrichment is visible rather than masked: production carries the
    // OpenClaw Seed tier while canonical replay has no enrichment carrier.
    const epTierDiff = inputClassification.expectedHostOrContractDifferences.find((difference) => difference.path === '$.evolution.epTier');
    expect(epTierDiff?.production).toBe(1);
    expect(epTierDiff?.replay).toBe(0);
    const sessionDiff = inputClassification.expectedHostOrContractDifferences.find((difference) => difference.path === '$.session.sessionId');
    expect(sessionDiff?.production).toBe(fixture.currentCall.invocationInput.sessionId ?? 's1');
    expect(sessionDiff?.replay).toBe('<missing>');
  });

  it('negative control: comparator detects OpenClaw history/outcome/facts drift', async () => {
    const source = fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f08-openclaw-true-target-read')!;
    const fixture = materialize(source);
    const invocation = fixture.currentCall.invocationInput;
    const captured = await captureProductionGateBoundary(
      fixture,
      OPENCLAW_TOOL_SEMANTICS,
      (request) => buildRuleContextIfEnabled(
        WorkspaceContext.fromHookContext({ workspaceDir: request.workspaceDir, sessionId: request.sessionId }),
        request.targetPath,
        request.sessionId,
        undefined,
      ),
      () => buildOpenClawRuleInputEnrichment({ toolName: invocation.toolName, params: invocation.params }),
    );
    const context = captured.providerContexts[0] as RuleContextV2;
    const drifted = clone(context);
    drifted.facts.priorReadOfTarget = 'no';
    expect(diffJsonValues(context, drifted).some((difference) => difference.path === '$.facts.priorReadOfTarget')).toBe(true);
    if (context.history.calls.length > 0) {
      const outcomeDrift = clone(context);
      outcomeDrift.history.calls[0].outcome = outcomeDrift.history.calls[0].outcome === 'success' ? 'failure' : 'success';
      expect(diffJsonValues(context, outcomeDrift).some((difference) => difference.path.includes('.outcome'))).toBe(true);
    }
  });

  it('production evidence parity statistics exclude rule-logic-isolated fixtures', () => {
    const evidence = fixtures.filter((fixture) => fixture.evaluationMode === 'evidence-fidelity');
    const isolated = fixtures.filter((fixture) => fixture.evaluationMode === 'rule-logic-isolated');
    expect(evidence.length).toBe(5);
    expect(isolated.length).toBe(2);
    expect(isolated.every((fixture) => Array.isArray(fixture.assumptionGrants) && fixture.assumptionGrants.length > 0)).toBe(true);
    expect(evidence.every((fixture) => fixture.assumptionGrants === undefined)).toBe(true);
    expect(summarizeEvidenceFidelityEpistemicLabels(fixtures)).toEqual({
      total: 5,
      missingLabels: 0,
      supported: 4,
      knownProductionLimitation: 1,
      unexpectedOraclePairs: 0,
    });
    expect(summarizeEvidenceFidelityEpistemicLabels(allFixtures)).toEqual({
      total: 14,
      missingLabels: 0,
      supported: 13,
      knownProductionLimitation: 1,
      unexpectedOraclePairs: 0,
    });
    expect(summarizeEvidenceFidelityEpistemicLabels(isolated).total).toBe(0);
  });
});
