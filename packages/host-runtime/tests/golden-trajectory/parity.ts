/**
 * PRI-1311 test-only production/replay parity comparator.
 *
 * This module contains no assembly semantics. The production side is captured
 * by dispatching the real production gate with the real host provider and a
 * recording wrapper around the production rule runtime. The replay side uses
 * the canonical Golden Trace input seam without manufacturing extra session or
 * enrichment data.
 */
import {
  createSyntheticRuleHostInput,
  validateRuleContextV2,
  type RuleContextV2,
  type RuleHostInput,
} from '@principles/core/runtime';
import type { HostEvent, HostEventResult } from '@principles/core/host';
import type { ToolSemanticRegistry } from '@principles/core/runtime/internalization/tool-semantic-registry';
import {
  createProductionRuleHostGate,
  type ProductionRuleContextRequest,
  type RuleContextProvider,
  type RuleInputEnrichmentProvider,
} from '../../src/production-rulehost-gate.js';
import {
  createNodeRuleImplementationRuntime,
  type RuleImplementationRuntime,
} from '../../src/rule-implementation-runtime.js';
import {
  boundProbe,
  loadProbeRules,
  seedProbeActivation,
  type GoldenFixture,
} from './harness.js';

export interface ParityDifference {
  path: string;
  production: unknown;
  replay: unknown;
}

export interface RuleInputParity {
  contextDifferences: ParityDifference[];
  actionDifferences: ParityDifference[];
  inputDifferences: ParityDifference[];
  productionValidationErrors: string[];
  replayValidationErrors: string[];
}

export interface CapturedProductionGateBoundary {
  providerRequests: ProductionRuleContextRequest[];
  providerContexts: unknown[];
  input: RuleHostInput | undefined;
  gateResult: HostEventResult;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeUndefined(value: unknown): unknown {
  return value === undefined ? '<undefined>' : value;
}

function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

export function diffJsonValues(production: unknown, replay: unknown, path = '$', output: ParityDifference[] = []): ParityDifference[] {
  if (output.length >= 30) return output;
  if (Object.is(production, replay)) return output;
  if (Array.isArray(production) && Array.isArray(replay)) {
    if (production.length !== replay.length) {
      output.push({ path: `${path}.length`, production: production.length, replay: replay.length });
      return output;
    }
    for (let index = 0; index < production.length; index += 1) {
      diffJsonValues(production[index], replay[index], `${path}[${index}]`, output);
      if (output.length >= 30) return output;
    }
    return output;
  }
  if (isObject(production) && isObject(replay)) {
    const keys = [...new Set([...Object.keys(production), ...Object.keys(replay)])].sort();
    for (const key of keys) {
      const productionHasKey = Object.hasOwn(production, key);
      const replayHasKey = Object.hasOwn(replay, key);
      if (productionHasKey !== replayHasKey) {
        output.push({
          path: `${path}.${key}`,
          production: productionHasKey ? normalizeUndefined(production[key]) : '<missing>',
          replay: replayHasKey ? normalizeUndefined(replay[key]) : '<missing>',
        });
      } else {
        diffJsonValues(production[key], replay[key], `${path}.${key}`, output);
      }
      if (output.length >= 30) return output;
    }
    return output;
  }
  output.push({ path, production: normalizeUndefined(production), replay: normalizeUndefined(replay) });
  return output;
}

export function jsonReplayRoundTrip<T>(value: T): T {
  return jsonClone(value);
}

function projectDirOf(fixture: GoldenFixture): string {
  // OpenClaw production does not receive a separate projectDir option: its
  // shared gate uses event.context.workspaceDir. The temporary workspace is the
  // isolated stand-in for the fixture's logical project root, and replay must
  // use the same stand-in rather than the literal original path.
  if (fixture.hostShape.host === 'openclaw') return fixture.currentCall.currentInvocation.workspaceDir;
  const projectDir = fixture.currentCall.invocationInput.projectDir;
  return typeof projectDir === 'string' ? projectDir : '/repo';
}

/**
 * Dispatch the real production gate and capture the exact JSON-visible input
 * delivered to the production rule implementation runtime.
 *
 * The implementationRuntime wrapper is observational only: it records then
 * delegates to createNodeRuleImplementationRuntime. The context provider and
 * optional enrichment provider are supplied by the host-specific test so the
 * host wiring remains explicit rather than being reimplemented here.
 */
export async function captureProductionGateBoundary(
  fixture: GoldenFixture,
  registry: ToolSemanticRegistry,
  ruleContextProvider: RuleContextProvider,
  ruleInputEnrichmentProvider?: RuleInputEnrichmentProvider,
): Promise<CapturedProductionGateBoundary> {
  const workspaceDir = fixture.currentCall.currentInvocation.workspaceDir;
  const invocation = fixture.currentCall.invocationInput;
  // Input capture requires one live digest-bound rule. Evidence-fidelity
  // fixtures intentionally do not bind a rule-under-test, so arm the existing
  // digest-pinned probe purely as an input-capture carrier. Its decision is not
  // used as assembly or evidence evidence.
  const carrierRule = loadProbeRules()['probe-retry-block-v1'];
  const seedFixture = fixture.provenance?.ruleUnderTest?.ruleId
    ? fixture
    : jsonClone({ ...fixture, provenance: { ...fixture.provenance, ruleUnderTest: { ruleId: 'probe-retry-block-v1', artifactDigest: carrierRule.artifactDigest } } });
  const probe = boundProbe(seedFixture);
  await seedProbeActivation(workspaceDir, seedFixture, probe.implementationCode);

  const delegate = createNodeRuleImplementationRuntime();
  const inputs: RuleHostInput[] = [];
  const recordingRuntime: RuleImplementationRuntime = {
    evaluateBatch(rules, input, timeoutMs) {
      inputs.push(jsonClone(input));
      return delegate.evaluateBatch(rules, input, timeoutMs);
    },
  };
  const providerRequests: ProductionRuleContextRequest[] = [];
  const providerContexts: unknown[] = [];
  const gate = createProductionRuleHostGate({
    projectDir: projectDirOf(fixture),
    hostKind: fixture.hostShape.host,
    toolSemantics: registry,
    ruleContextProvider: async (request) => {
      providerRequests.push(jsonClone(request));
      const context = await ruleContextProvider(request);
      providerContexts.push(context === undefined ? undefined : jsonClone(context));
      return context;
    },
    ...(ruleInputEnrichmentProvider ? { ruleInputEnrichmentProvider } : {}),
    implementationRuntime: recordingRuntime,
    affectedToolsObservability: { enabled: false },
  });
  const event: HostEvent = {
    kind: 'before_tool_call',
    context: {
      workspaceDir,
      sessionId: invocation.sessionId ?? 's1',
      toolName: invocation.toolName,
    },
    rawPayload: { toolInput: { toolName: invocation.toolName, params: invocation.params } },
    source: 'test',
  };
  const gateResult = await gate(event);
  return { providerRequests, providerContexts, input: inputs[0], gateResult };
}

/** Build the input through the canonical offline Golden Trace replay seam. */
export function buildReplayBoundaryInput(
  fixture: GoldenFixture,
  context: RuleContextV2,
  registry: ToolSemanticRegistry,
): RuleHostInput {
  const invocation = fixture.currentCall.invocationInput;
  return createSyntheticRuleHostInput(
    { toolName: invocation.toolName, params: invocation.params },
    { context },
    { projectDir: projectDirOf(fixture), toolSemantics: registry },
  );
}

export function compareCapturedProductionWithReplay(
  fixture: GoldenFixture,
  productionInput: RuleHostInput,
  registry: ToolSemanticRegistry,
): RuleInputParity & { replayInput: RuleHostInput; replayContext: RuleContextV2 } {
  const productionContext = productionInput.context;
  if (!productionContext) throw new Error(`${fixture.fixtureId}: captured production input has no RuleContextV2`);
  // Offline golden traces persist as JSON. The round trip models the real
  // replay storage boundary rather than manufacturing an independent assembler.
  const replayContext = jsonReplayRoundTrip(productionContext);
  const replayInput = buildReplayBoundaryInput(fixture, replayContext, registry);
  return {
    replayInput,
    replayContext,
    contextDifferences: diffJsonValues(productionInput.context, replayInput.context),
    actionDifferences: diffJsonValues(productionInput.action, replayInput.action),
    inputDifferences: diffJsonValues(productionInput, replayInput),
    productionValidationErrors: validateRuleContextV2(productionContext).errors,
    replayValidationErrors: validateRuleContextV2(replayContext).errors,
  };
}

export function formatDifferences(differences: readonly ParityDifference[]): string {
  return differences.map((difference) => `${difference.path}: production=${JSON.stringify(difference.production)} replay=${JSON.stringify(difference.replay)}`).join('\n');
}

export interface InputDifferenceClassification {
  expectedHostOrContractDifferences: ParityDifference[];
  unexpectedDifferences: ParityDifference[];
  missingExpectedPaths: string[];
}

/**
 * The canonical GoldenTrace case schema cannot carry session identity. That is
 * a real replay-contract limitation and must remain visible. OpenClaw also has
 * production-only epTier enrichment. All other input fields remain compared.
 */
export function classifyInputDifferences(
  fixture: GoldenFixture,
  differences: readonly ParityDifference[],
): InputDifferenceClassification {
  const expectedPaths = ['$.session.sessionId'];
  if (fixture.hostShape.host === 'openclaw') expectedPaths.push('$.evolution.epTier');
  const expectedHostOrContractDifferences = differences.filter((difference) => expectedPaths.includes(difference.path));
  const unexpectedDifferences = differences.filter((difference) => !expectedPaths.includes(difference.path));
  const missingExpectedPaths = expectedPaths.filter((expected) => !differences.some((difference) => difference.path === expected));
  return { expectedHostOrContractDifferences, unexpectedDifferences, missingExpectedPaths };
}

export type EpistemicAssessment = 'supported' | 'known-production-limitation' | 'unexpected-mismatch' | 'not-expressible';

export interface EvidenceFidelityEpistemicLabelSummary {
  total: number;
  missingLabels: number;
  supported: number;
  knownProductionLimitation: number;
  unexpectedOraclePairs: number;
}

/**
 * Summarize the independent oracle labels for the evidence-fidelity population.
 * Per-fixture tests still compare the real assembled context; this summary is
 * the machine guard that the population itself is complete and that the
 * report's 13/1 split cannot silently drift.
 */
export function summarizeEvidenceFidelityEpistemicLabels(fixtures: readonly GoldenFixture[]): EvidenceFidelityEpistemicLabelSummary {
  const evidence = fixtures.filter((fixture) => fixture.evaluationMode === 'evidence-fidelity');
  let missingLabels = 0;
  let supported = 0;
  let knownProductionLimitation = 0;
  let unexpectedOraclePairs = 0;
  for (const fixture of evidence) {
    const assembled = fixture.expectations.evidence.assembledPriorReadOfTarget;
    const epistemic = fixture.expectations.evidence.epistemicPriorReadOfTarget;
    if (epistemic === undefined) {
      missingLabels += 1;
    } else if (assembled === epistemic) {
      supported += 1;
    } else if (assembled === 'no' && epistemic === 'unknown') {
      knownProductionLimitation += 1;
    } else {
      unexpectedOraclePairs += 1;
    }
  }
  return { total: evidence.length, missingLabels, supported, knownProductionLimitation, unexpectedOraclePairs };
}

export function assessEpistemicPriorRead(fixture: GoldenFixture, context: RuleContextV2): EpistemicAssessment {
  const epistemic = fixture.expectations.evidence.epistemicPriorReadOfTarget;
  if (epistemic === undefined) return 'not-expressible';
  const assembled = context.facts.priorReadOfTarget;
  if (assembled === epistemic) return 'supported';
  if (assembled === 'no' && epistemic === 'unknown') return 'known-production-limitation';
  return 'unexpected-mismatch';
}

export function visibleSequenceIds(context: RuleContextV2): number[] {
  return context.history.calls.map((call) => call.sequenceId);
}

export function isNondecreasing(values: readonly number[]): boolean {
  return values.every((value, index) => index === 0 || value >= (values[index - 1] ?? Number.NEGATIVE_INFINITY));
}
