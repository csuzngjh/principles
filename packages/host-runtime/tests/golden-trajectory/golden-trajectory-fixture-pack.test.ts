import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProductionGateDeps } from '@principles/core/runtime';
import { CODEX_TOOL_SEMANTICS } from '../../../codex-adapter/src/tool-semantics.js';
import { WORKBUDDY_TOOL_SEMANTICS } from '../../../workbuddy-adapter/src/tool-semantics.js';
import {
  FIXTURE_DIR,
  assembleHostFixture,
  assertEvidenceExpectations,
  assertProbeDecision,
  boundProbe,
  buildProbeInput,
  evaluateProbe,
  executeProductionGateDecision,
  insertRowsIntoTrajectoryDb,
  materializeFixturePathsForPlatform,
  projectedRows,
  scanAssembledContext,
  validateFixtureEnvelope,
  type GoldenFixture,
} from './harness.js';

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)); }
function familyOf(id: string): string { return id.match(/^cae1a-(f\d+)/)?.[1] ?? ''; }
function loadFixtures(): GoldenFixture[] {
  return fs.readdirSync(FIXTURE_DIR)
    .filter((name) => name.endsWith('.json') && name !== 'manifest.json')
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8')));
}
const fixtures = loadFixtures();
const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'manifest.json'), 'utf8'));
const hostRuntimeFixtures = fixtures.filter((fixture) => fixture.hostShape.host !== 'openclaw');
const temporaryDirs: string[] = [];

function materialize(fixture: GoldenFixture): GoldenFixture {
  const copy = materializeFixturePathsForPlatform(fixture);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `pd-cae-${fixture.fixtureId}-`));
  temporaryDirs.push(workspace);
  copy.currentCall.currentInvocation.workspaceDir = workspace;
  insertRowsIntoTrajectoryDb(workspace, projectedRows(copy));
  return copy;
}

async function assembleMaterialized(fixture: GoldenFixture) {
  const materialized = materialize(fixture);
  return { materialized, ...(await assembleHostFixture(materialized)) };
}

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('PRI-1310 offline Golden Trace envelope validation', () => {
  it('loads exactly the checked-in manifest set and validates every envelope with schema plus semantic checks', () => {
    expect(fixtures.map((fixture) => fixture.fixtureId).sort()).toEqual([...manifest.fixtureIds].sort());
    expect(fixtures.length).toBe(manifest.counts.total);
    for (const fixture of fixtures) expect(validateFixtureEnvelope(fixture), fixture.fixtureId).toEqual([]);
    expect(manifest.counts.evidenceFidelity).toBe(fixtures.filter((fixture) => fixture.evaluationMode === 'evidence-fidelity').length);
    expect(manifest.counts.ruleLogicIsolated).toBe(fixtures.filter((fixture) => fixture.evaluationMode === 'rule-logic-isolated').length);
  });

  it('covers all twelve scenario-family prefixes', () => {
    expect(new Set(fixtures.map((fixture) => familyOf(fixture.fixtureId)))).toEqual(new Set(['f01','f02','f03','f04','f05','f06','f07','f08','f09','f10','f11','f12']));
  });

  it('keeps the test-only schema copy byte-identical to the frozen contract block', () => {
    const contract = fs.readFileSync(path.resolve(process.cwd(), '../../docs/reviews/PD-CAE-STAGE1A-REPLAY-CONTRACT.md'), 'utf8');
    const lines = contract.split(/\r?\n/);
    const section = lines.findIndex((line) => line.includes('2.8 JSON Schema'));
    const start = lines.findIndex((line, index) => index > section && line.trim() === '```json');
    const end = lines.findIndex((line, index) => index > start && line.trim() === '```');
    const authoritative = lines.slice(start + 1, end).join('\n') + '\n';
    const copy = fs.readFileSync(path.resolve(FIXTURE_DIR, '../schema/cae-stage1a-envelope-v1.json'), 'utf8');
    expect(copy).toBe(authoritative);
  });

  it('schema validation itself rejects a structurally invalid envelope', () => {
    const bad = clone(fixtures[0]);
    delete bad.fixtureId;
    expect(validateFixtureEnvelope(bad).join('\n')).toContain('schema: $: missing required fixtureId');
  });

  it('rejects direct and nested truth leakage', () => {
    const source = fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f01-blind-logic-wb')!;
    const direct = clone(source);
    direct.currentCall.invocationInput.truth = { sameResource: true };
    expect(validateFixtureEnvelope(direct).join('\n')).toContain('leaked oracle/derived key truth');
    const nested = clone(source);
    nested.events[0].row.params_json = JSON.stringify({ file_path: '/repo/src/a.ts', resourceIdentity: '/repo/src/a.ts' });
    expect(validateFixtureEnvelope(nested).join('\n')).toContain('params_json: leaked oracle/derived key resourceIdentity');
  });

  it('rejects authored derived fields and fabricated causal ordering fields in rows', () => {
    const source = fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f01-blind-logic-wb')!;
    for (const key of ['canonicalKind','normalizedPath','occurredAt','causalSequence']) {
      const bad = clone(source);
      bad.events[0].row[key] = key === 'causalSequence' ? 1 : 'fabricated';
      expect(validateFixtureEnvelope(bad).join('\n')).toContain('additional property');
    }
  });

  it('rejects host-native ordering claims, repeated-failure YES in evidence-fidelity, and evidence assumption grants', () => {
    const source = fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f01-blind-evidence-wb')!;
    const ordered = clone(source);
    ordered.expectations.evidence.orderingEvidence = 'host-native-verified';
    expect(validateFixtureEnvelope(ordered).join('\n')).toContain('host-native-verified ordering evidence');
    const yes = clone(source);
    yes.expectations.decision.ruleDecision = { kind: 'exact', values: ['requireApproval'] };
    expect(validateFixtureEnvelope(yes).join('\n')).toContain('must not expect repeated-failure YES');
    const grants = clone(source);
    grants.assumptionGrants = ['ordering-assumed'];
    expect(validateFixtureEnvelope(grants).join('\n')).toContain('carries assumptionGrants');
  });

  it('rejects production-impossible verified rows, false outcome provenance, and inconsistent live errors', () => {
    const verified = clone(fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f06-verified-insert-inversion')!);
    verified.events.find((event: any) => event.eventId === 'e-verified-insert').row.duration_ms = 10;
    expect(validateFixtureEnvelope(verified).join('\n')).toContain('verified INSERT carries fields');

    const successAsError = clone(fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f08-openclaw-true-target-read')!);
    successAsError.events.find((event: any) => event.eventId === 'e2').scenarioMeta.outcomeEvidenceClass = 'live-envelope-error';
    expect(validateFixtureEnvelope(successAsError).join('\n')).toContain('live-envelope-error must be failure evidence');

    const inconsistentLive = clone(fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f01-blind-evidence-wb')!);
    inconsistentLive.events[0].row.error_type = 'write_conflict';
    inconsistentLive.events[0].row.error_message = 'write conflict';
    expect(validateFixtureEnvelope(inconsistentLive).join('\n')).toContain('does not match production derivation');

    const unordered = clone(fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f01-blind-evidence-wb')!);
    unordered.events[0].row.id = 99;
    unordered.events.push(clone(unordered.events[0]));
    unordered.events[1].eventId = 'e-later';
    unordered.events[1].row.id = 98;
    expect(validateFixtureEnvelope(unordered).join('\n')).toContain('ascending row.id');

    const unsanitizedParams = clone(fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f01-blind-evidence-wb')!);
    unsanitizedParams.events[0].row.params_json = JSON.stringify({ file_path: '/repo/src/a.ts', content: 'x' });
    expect(validateFixtureEnvelope(unsanitizedParams).join('\n')).toContain('sanitized stable storage shape');

    const missingPreview = clone(fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f01-blind-evidence-wb')!);
    missingPreview.events[0].row.result_preview = null;
    expect(validateFixtureEnvelope(missingPreview).join('\n')).toContain('serialized preview');

    const codexLiveExit = clone(fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f05-unknown-codex')!);
    const liveShell = codexLiveExit.events.find((event: any) => event.eventId === 'e1')!;
    liveShell.scenarioMeta.outcomeEvidenceClass = 'live-exit-code';
    liveShell.row.outcome = 'failure';
    liveShell.row.exit_code = 1;
    expect(validateFixtureEnvelope(codexLiveExit).join('\n')).toContain('Codex Bash live PostToolUse evidence is text-only unknown');

    const productionLookingIdentity = clone(fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f01-blind-evidence-wb')!);
    productionLookingIdentity.events[0].row.result_preview = productionLookingIdentity.events[0].row.result_preview.replace(/fixture-synthetic-[^"]+/, `host_${'0'.repeat(64)}`);
    expect(validateFixtureEnvelope(productionLookingIdentity).join('\n')).toContain('fabricated production-looking host sha256 identities');

    const uncharacterizedDuration = clone(fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f01-blind-evidence-wb')!);
    uncharacterizedDuration.events[0].row.duration_ms = 10;
    expect(validateFixtureEnvelope(uncharacterizedDuration).join('\n')).toContain('duration_ms evidence');

    const unexplainedSynthetic = clone(fixtures.find((fixture) => fixture.fixtureId === 'cae1a-f09-synthetic-apply-patch')!);
    unexplainedSynthetic.description = 'Synthetic target attribution only.';
    expect(validateFixtureEnvelope(unexplainedSynthetic).join('\n')).toContain('authored-synthetic evidence use must be self-described');
  });
});

describe('PRI-1310 production assembly over decision-time snapshot rows', () => {
  it.each(hostRuntimeFixtures.map((fixture) => [fixture.fixtureId, fixture] as const))('assembles %s through the production provider and matches evidence expectations', async (_id, fixture) => {
    const { materialized, action, context, unavailableReason } = await assembleMaterialized(fixture);
    expect(scanAssembledContext(context)).toEqual([]);
    const assemblyExpectation = fixture.assembly.assemblyExpectation;
    if (assemblyExpectation?.currentCanonicalKind !== undefined) expect(action.canonicalKind).toBe(assemblyExpectation.currentCanonicalKind);
    if (assemblyExpectation?.currentNormalizedPath !== undefined) expect(action.normalizedPath).toBe(assemblyExpectation.currentNormalizedPath);
    assertEvidenceExpectations(materialized, context, unavailableReason);
    if (materialized.evaluationMode === 'evidence-fidelity' && materialized.expectations.decision.ruleDecision.kind !== 'no-expectation') {
      const semantics = materialized.hostShape.host === 'codex' ? CODEX_TOOL_SEMANTICS : WORKBUDDY_TOOL_SEMANTICS;
      const gateResult = await executeProductionGateDecision(materialized, context!, semantics);
      expect(gateResult.decision).toBe(materialized.expectations.decision.gateDecision);
      if (materialized.expectations.decision.ruleDecision.kind === 'neutral-or-absent') {
        expect(gateResult.decision).toBe('allow');
        expect(gateResult.metadata?.['evaluatedLiveRules']).toBe(0);
      }
    }
  });

  it('is deterministic across repeated independent snapshot assembly', async () => {
    for (const fixture of hostRuntimeFixtures.filter((entry) => entry.hostShape.host === 'workbuddy').slice(0, 5)) {
      const first = await assembleMaterialized(fixture);
      const second = await assembleMaterialized(fixture);
      expect(JSON.stringify(second.context)).toBe(JSON.stringify(first.context));
      expect(JSON.stringify(second.action)).toBe(JSON.stringify(first.action));
    }
  }, 15_000);

  it('verified-update projection uses preUpdateOutcome rather than final post-verification outcome', () => {
    const fixture = clone(fixtures.find((entry) => entry.fixtureId === 'cae1a-f06-verified-insert-inversion')!);
    const verified = fixture.events.find((event: any) => event.eventId === 'e-verified-insert')!;
    verified.scenarioMeta.writerOperation = 'verified_update';
    verified.scenarioMeta.preUpdateOutcome = 'unknown';
    verified.row.outcome = 'failure';
    const projected = projectedRows(fixture).find((row) => row.id === verified.row.id);
    expect(projected?.outcome).toBe('unknown');
    expect(projected?.exit_code).toBeNull();

    const isolated = clone(fixtures.find((entry) => entry.fixtureId === 'cae1a-f12-codex-approval-contract-only')!);
    const isolatedProjected = projectedRows(isolated).find((row) => row.id === isolated.events[0].row.id);
    expect(isolated.evaluationMode).toBe('rule-logic-isolated');
    expect(isolated.assumptionGrants).toContain('outcome-assumed');
    expect(isolatedProjected?.outcome).toBe('failure');
    expect(isolatedProjected?.exit_code).toBe(1);
  });

  it('as-of-decision projection excludes rows written at or after the cutoff', () => {
    const fixture = clone(fixtures.find((entry) => entry.fixtureId === 'cae1a-f01-blind-evidence-wb')!);
    fixture.events[0].row.created_at = fixture.currentCall.currentInvocation.cutoffAt;
    expect(projectedRows(fixture)).toEqual([]);
  });

  it('backfill-order-inversion fixtures instantiate real insertion/causal inversion', () => {
    const fixture = fixtures.find((entry) => entry.fixtureId === 'cae1a-f06-verified-insert-inversion')!;
    const observed = fixture.events
      .filter((event: any) => event.eventKind === 'observed')
      .map((event: any) => ({ id: Number(event.row.id), causal: Number(event.scenarioMeta.truth.causalPosition) }));
    expect(observed).toContainEqual({ id: 101, causal: 2 });
    expect(observed).toContainEqual({ id: 105, causal: 1 });
  });
});

describe('PRI-1310 rule-logic-isolated evaluation', () => {
  it.each(hostRuntimeFixtures.filter((fixture) => fixture.evaluationMode === 'rule-logic-isolated').map((fixture) => [fixture.fixtureId, fixture] as const))('executes bound probe for %s', async (_id, fixture) => {
    const { materialized, action, context } = await assembleMaterialized(fixture);
    expect(context?.history.status).toBe('available');
    const probe = boundProbe(materialized);
    const input = buildProbeInput(materialized, action, context!);
    const expected = materialized.expectations.decision.goldenTraceMapping?.expectedDecision;
    if ((expected === 'allow' || expected === 'block') && materialized.expectations.decision.goldenTraceMapping) {
      const gate = createProductionGateDeps();
      const trace = {
        traceId: materialized.fixtureId,
        version: 1 as const,
        createdAt: '2026-11-29T00:00:00.000Z',
        cases: [{
          caseId: materialized.fixtureId,
          kind: materialized.expectations.decision.goldenTraceMapping?.kind,
          toolName: materialized.currentCall.invocationInput.toolName,
          params: materialized.currentCall.invocationInput.params,
          expectedDecision: expected,
          ruleContext: input.context ?? undefined,
        }],
      };
      const semantics = materialized.hostShape.host === 'codex' ? CODEX_TOOL_SEMANTICS : WORKBUDDY_TOOL_SEMANTICS;
      const replayProjectDir = typeof materialized.currentCall.invocationInput.projectDir === 'string' ? materialized.currentCall.invocationInput.projectDir : '/repo';
      const replay = gate.evaluateInSandbox(probe.implementationCode, trace, { projectDir: replayProjectDir, toolSemantics: semantics });
      expect(replay.failedCases).toEqual([]);
      expect(replay.success).toBe(true);
    }
    const result = evaluateProbe(probe.implementationCode, input);
    assertProbeDecision(materialized, result);
    if (materialized.fixtureId.startsWith('cae1a-f12-')) {
      const semantics = materialized.hostShape.host === 'codex' ? CODEX_TOOL_SEMANTICS : WORKBUDDY_TOOL_SEMANTICS;
      const gateResult = await executeProductionGateDecision(materialized, input.context!, semantics);
      expect(gateResult.decision).toBe(materialized.expectations.decision.gateDecision);
      if (result.decision === 'requireApproval') {
        expect(gateResult.decision).toBe('allow');
        expect(gateResult.metadata?.['ruleDecision']).toBe('requireApproval');
      }
      if (result.decision === 'block') expect(gateResult.decision).toBe('deny');
    }
  });
});
