import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import {
  buildRuleHostAction,
  validateRuleContextV2,
  sanitizeToolParams,
  computeArtifactDigest,
  mapPiArtifactRow,
  SqliteConnection,
  SqliteActivationSafetyStore,
  SqliteActivationStateStore,
  SqliteApprovalQueueStore,
  type PiArtifactRow,
  type RuleContextV2,
  type RuleHostInput,
} from '@principles/core/runtime';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import type { HostEvent, HostEventResult } from '@principles/core/host';
import { buildRuleHostInput } from '@principles/core/runtime/internalization/rule-host-input-builder';
import { createNodeRuleImplementationRuntime } from '../../src/rule-implementation-runtime.js';
import { createProductionRuleHostGate, type RuleContextProvider } from '../../src/production-rulehost-gate.js';
import { createCodexRuleContextProvider } from '../../src/codex-rule-context-provider.js';
import { CODEX_TOOL_SEMANTICS } from '../../../codex-adapter/src/tool-semantics.js';
import { createWorkbuddyRuleContextProvider } from '../../src/workbuddy-rule-context-provider.js';
import { WORKBUDDY_TOOL_SEMANTICS } from '../../../workbuddy-adapter/src/tool-semantics.js';
import type { ToolSemanticRegistry } from '@principles/core/runtime/internalization/tool-semantic-registry';

const here = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURE_DIR = path.resolve(here, '../fixtures/golden-trajectory/v1');
const SCHEMA_PATH = path.resolve(here, '../fixtures/golden-trajectory/schema/cae-stage1a-envelope-v1.json');
export const PROBE_PATH = path.resolve(here, '../fixtures/golden-trajectory/probe-rules.json');

export type GoldenFixture = any;

const VIRTUAL_FIXTURE_PROJECT_ROOT = '/repo';

function replaceVirtualFixtureProjectRoot(value: string, hostProjectRoot: string): string {
  return value.replace(/(^|[^A-Za-z0-9_.-])\/repo(?=\/|$|[\s"'`=:,;])/g, (_match, prefix: string) => `${prefix}${hostProjectRoot}`);
}

function mapVirtualFixtureProjectRootStrings(value: unknown, hostProjectRoot: string): unknown {
  if (typeof value === 'string') return replaceVirtualFixtureProjectRoot(value, hostProjectRoot);
  if (Array.isArray(value)) return value.map((item) => mapVirtualFixtureProjectRootStrings(item, hostProjectRoot));
  if (typeof value === 'object' && value !== null) {
    const mapped: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) mapped[key] = mapVirtualFixtureProjectRootStrings(child, hostProjectRoot);
    return mapped;
  }
  return value;
}

function materializeParamsJsonPaths(paramsJson: string, hostProjectRoot: string): string {
  try {
    return JSON.stringify(mapVirtualFixtureProjectRootStrings(JSON.parse(paramsJson), hostProjectRoot));
  } catch {
    return paramsJson;
  }
}

export function materializeFixturePathsForPlatform(
  fixture: GoldenFixture,
  platform: NodeJS.Platform = process.platform,
  resolvePath: (value: string) => string = path.resolve,
): GoldenFixture {
  const copy = JSON.parse(JSON.stringify(fixture));
  if (platform !== 'win32') return copy;
  const hostProjectRoot = resolvePath(VIRTUAL_FIXTURE_PROJECT_ROOT);
  for (const event of copy.events ?? []) {
    const row = event?.row;
    if (!row) continue;
    if (typeof row.project_dir === 'string') row.project_dir = replaceVirtualFixtureProjectRoot(row.project_dir, hostProjectRoot);
    if (typeof row.params_json === 'string') row.params_json = materializeParamsJsonPaths(row.params_json, hostProjectRoot);
  }
  const invocation = copy.currentCall?.invocationInput;
  if (invocation) {
    if (typeof invocation.projectDir === 'string') invocation.projectDir = replaceVirtualFixtureProjectRoot(invocation.projectDir, hostProjectRoot);
    if (invocation.params !== undefined) invocation.params = mapVirtualFixtureProjectRootStrings(invocation.params, hostProjectRoot);
  }
  return copy;
}

let cachedAjvValidator: ((value: unknown) => boolean) & { errors?: any[] } | undefined;

/**
 * Validate with a real JSON Schema draft-2020-12 implementation. The repository
 * is not allowed to gain a dependency for this test-only task, so the test uses
 * the already locked dev-transitive Ajv 2020 implementation and fails loudly if
 * the install tree does not provide it. Semantic contract checks remain in
 * validateFixtureEnvelope; Ajv owns schema semantics.
 */
export function validateJsonSchemaDraft2020(fixture: unknown, schema: Record<string, any>): string[] {
  if (!cachedAjvValidator) {
    const require = createRequire(import.meta.url);
    const modulePath = '../../../../node_modules/app-builder-lib/node_modules/ajv/dist/2020.js';
    const imported = require(modulePath);
    const Ajv2020 = imported.default ?? imported;
    const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: true });
    ajv.addFormat('date-time', {
      type: 'string',
      validate: (value: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value)),
    });
    cachedAjvValidator = ajv.compile(schema) as ((value: unknown) => boolean) & { errors?: any[] };
  }
  const valid = cachedAjvValidator(fixture);
  if (valid) return [];
  return (cachedAjvValidator.errors ?? []).map((error: any) => {
    const at = error.instancePath ? `$${error.instancePath.replace(/\//g, '.').replace(/\[(\d+)\]/g, '[$1]')}` : '$';
    if (error.keyword === 'required') return `${at}: missing required ${error.params.missingProperty}`;
    if (error.keyword === 'additionalProperties') return `${at}: additional property ${error.params.additionalProperty}`;
    if (error.keyword === 'enum') return `${at}: enum mismatch`;
    if (error.keyword === 'const') return `${at}: expected const ${JSON.stringify(error.params.allowedValue)}`;
    return `${at}: ${error.keyword} ${error.message ?? 'validation failed'}`;
  });
}

export function loadEnvelopeSchema(): Record<string, any> {
  return JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
}

const POSITIVE = new Set(['blind_retry_after_failure']);
const NEGATIVE = new Set(['verify_then_retry', 'idempotent_retry', 'different_target']);
const INCONCLUSIVE = new Set(['unknown_outcome', 'backfill_order_inversion', 'opaque_target', 'synthetic_target', 'truncated_history', 'duplicate_calls', 'cross_host_attribution']);
const HOST_TOOLS: Record<string, Set<string>> = {
  workbuddy: new Set(['Write', 'Edit', 'Read', 'Grep', 'Glob', 'Bash']),
  codex: new Set(['Bash', 'apply_patch', 'pd_submit_pain']),
  openclaw: new Set(['write', 'edit', 'apply_patch', 'exec', 'sessions_spawn', 'read']),
};
const ORACLE_KEYS = new Set([
  'truth', 'resourceIdentity', 'causalPosition', 'targetAttributionOracle', 'orderUnknownReason',
  'isObservationOfTarget', 'idempotentEffect', 'canonicalKind', 'normalizedPath', 'occurredAt',
  'occurred_at', 'causalSequence', 'orderingConfidence', 'outcomeConfidence', 'trueOutcome',
  'expectedDecision', 'outcomeEvidenceClass', 'coverageProvenance', 'assumptionGrants',
  'targetPresence', 'gateEntry', 'ruleHostEvaluability', 'scenarioMeta', 'oracle',
]);

function scanOracleKeys(value: unknown, errors: string[], where: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanOracleKeys(item, errors, `${where}[${index}]`));
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (ORACLE_KEYS.has(key)) errors.push(`${where}: leaked oracle/derived key ${key}`);
    scanOracleKeys(child, errors, `${where}.${key}`);
  }
}

function rowParams(row: Record<string, unknown>): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(String(row.params_json));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function liveWriterErrorType(errorMessage: unknown): string | null {
  return typeof errorMessage === 'string' && errorMessage.length > 0 ? errorMessage.split(/[\s:]/, 1)[0] ?? null : null;
}

/**
 * PRI-1313: exported for the mutation-corpus generator so derived storage
 * realism has exactly one implementation (no second truth source).
 */
export function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string') return JSON.stringify(value.slice(0, 2_000));
    if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
    return JSON.stringify(String(value));
  }
  if (Array.isArray(value)) return `[${value.slice(0, 50).map((item) => stableSerialize(item)).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort().slice(0, 50);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableSerialize((value as Record<string, unknown>)[key])}`).join(',')}}`;
}

/**
 * PRI-1313: exported for the mutation-corpus generator so derived storage
 * realism has exactly one implementation (no second truth source).
 */
export function syntheticLiveResult(row: Record<string, unknown>, outcomeClass: unknown): unknown {
  // Test-only declared logical result shape. It is intentionally NOT claimed to
  // be a writer-validated host preimage; the preview id uses a fixture-synthetic
  // namespace so these rows cannot be mistaken for exact production-writer output.
  if (outcomeClass === 'live-exit-code') return { exitCode: row.exit_code };
  if ((outcomeClass === 'live-envelope-error' || outcomeClass === 'live-channel-contract') && row.outcome === 'failure') return { message: row.error_message ?? 'failure' };
  if (outcomeClass === 'live-channel-contract' && row.outcome === 'success') return { toolResponse: 'text output' };
  if (outcomeClass === 'live-result-shape-inferred') return { ok: true };
  if (outcomeClass === 'none-unknown') return 'text output';
  if (outcomeClass === 'authored-synthetic' && row.outcome === 'failure') return { message: row.error_message ?? 'failure' };
  return { ok: row.outcome === 'success' };
}

function validateStoredEvidenceShape(
  row: Record<string, unknown>,
  writer: unknown,
  outcomeClass: unknown,
  preUpdateOutcome: unknown,
  fixtureId: string,
  eventId: string,
  errors: string[],
): void {
  const params = rowParams(row);
  if (!params) {
    errors.push(`${eventId}: params_json is not a JSON object`);
    return;
  }
  if (writer === 'verified_insert') {
    if (typeof params['<array-input>'] !== 'string') errors.push(`${eventId}: verified Codex transcript params must use sanitized <array-input> shape`);
    return;
  }
  if (writer !== 'live_insert' && writer !== 'verified_update') return;
  const expectedParams = stableSerialize(sanitizeToolParams(params, '/repo'));
  if (row.params_json !== expectedParams) errors.push(`${eventId}: params_json does not match production sanitized stable storage shape`);
  if (typeof row.result_preview !== 'string' || row.result_preview.length === 0) {
    errors.push(`${eventId}: ${String(writer)} result_preview is not a serialized preview string`);
    return;
  }
  const syntheticEventId = `fixture-synthetic-${fixtureId}-${eventId}`;
  const logicalResult = writer === 'verified_update'
    ? 'text output'
    : syntheticLiveResult(row, outcomeClass);
  const expectedPreview = stableSerialize({ eventId: syntheticEventId, result: logicalResult });
  if (row.result_preview !== expectedPreview) {
    errors.push(`${eventId}: result_preview does not match the declared fixture-synthetic logical storage shape`);
  }
  if (!row.result_preview.includes(`"eventId":"${syntheticEventId}"`)) {
    errors.push(`${eventId}: result_preview uses a production-looking or foreign event identity instead of the fixture-synthetic namespace`);
  }
  if (/host_[a-f0-9]{64}/.test(row.result_preview)) {
    errors.push(`${eventId}: fixture must not store fabricated production-looking host sha256 identities`);
  }
  if (writer === 'verified_update' && preUpdateOutcome !== 'unknown') {
    errors.push(`${eventId}: verified transcript upgrades are production-possible only from a live unknown row`);
  }
}

function validateOutcomeEvidenceShape(
  row: Record<string, unknown>,
  outcomeClass: unknown,
  writer: unknown,
  host: string,
  eventId: string,
  errors: string[],
): void {
  if (writer === 'live_insert') {
    const expectedErrorType = liveWriterErrorType(row.error_message);
    if (row.error_type !== expectedErrorType) {
      errors.push(`${eventId}: live_insert error_type ${String(row.error_type)} does not match production derivation ${String(expectedErrorType)}`);
    }
  }
  if (row.outcome === 'unknown' && !['none-unknown', 'verified-transcript-upgrade', 'authored-synthetic'].includes(String(outcomeClass))) {
    errors.push(`${eventId}: unknown outcome uses impossible outcomeEvidenceClass ${String(outcomeClass)}`);
  }
  if (outcomeClass === 'live-envelope-error') {
    if (row.outcome !== 'failure' || typeof row.error_message !== 'string' || row.error_message.length === 0) {
      errors.push(`${eventId}: live-envelope-error must be failure evidence with an error message`);
    }
  }
  if (writer === 'live_insert' && host === 'codex' && row.tool_name === 'Bash') {
    if (outcomeClass !== 'none-unknown' || row.outcome !== 'unknown' || row.exit_code !== null || row.error_type !== null || row.error_message !== null) {
      errors.push(`${eventId}: Codex Bash live PostToolUse evidence is text-only unknown; exit/error outcomes require verified transcript evidence`);
    }
  }
  if (outcomeClass === 'live-exit-code') {
    const expectedOutcome = row.exit_code === 0 ? 'success' : 'failure';
    if (typeof row.exit_code !== 'number' || !Number.isInteger(row.exit_code) || row.outcome !== expectedOutcome) {
      errors.push(`${eventId}: live-exit-code outcome/exit_code mismatch`);
    }
    if (row.error_type !== null || row.error_message !== null) errors.push(`${eventId}: pure live-exit-code evidence carries error-envelope fields`);
  }
  if (outcomeClass === 'live-channel-contract') {
    if (host !== 'workbuddy') errors.push(`${eventId}: live-channel-contract is not valid non-WorkBuddy channel evidence`);
    if (!['success', 'failure'].includes(String(row.outcome))) errors.push(`${eventId}: live-channel-contract must have final success/failure outcome`);
  }
  if (outcomeClass === 'live-result-shape-inferred') {
    if (row.outcome !== 'success' || row.exit_code !== null || row.error_type !== null || row.error_message !== null) {
      errors.push(`${eventId}: shape-inferred success carries stronger exit/error evidence`);
    }
  }
  if (outcomeClass === 'verified-transcript-upgrade') {
    if (host !== 'codex') errors.push(`${eventId}: verified transcript capability generalized beyond Codex`);
    if (!['success', 'failure'].includes(String(row.outcome)) || typeof row.exit_code !== 'number' || !Number.isInteger(row.exit_code)) {
      errors.push(`${eventId}: verified transcript upgrade lacks final outcome plus integer exit code`);
    }
    if (row.error_type !== null || row.error_message !== null) errors.push(`${eventId}: verified transcript rows must not carry live error-envelope fields`);
  }
}

export function validateFixtureEnvelope(fixture: GoldenFixture): string[] {
  const errors = validateJsonSchemaDraft2020(fixture, loadEnvelopeSchema()).map((error) => `schema: ${error}`);
  const labels = new Set<string>(fixture.scenarioLabels);
  const expectedControl = [...labels].some((label) => INCONCLUSIVE.has(label))
    ? 'inconclusive_evidence'
    : [...labels].some((label) => POSITIVE.has(label))
      ? 'positive_control'
      : 'negative_control';
  if (fixture.controlClass !== expectedControl) errors.push(`controlClass ${fixture.controlClass}; conservative expected ${expectedControl}`);
  for (const label of labels) if (!POSITIVE.has(label) && !NEGATIVE.has(label) && !INCONCLUSIVE.has(label)) errors.push(`unknown scenario label ${label}`);
  if (fixture.evaluationMode === 'evidence-fidelity' && fixture.assumptionGrants) errors.push('evidence-fidelity fixture carries assumptionGrants');
  if (fixture.evaluationMode === 'rule-logic-isolated' && (!fixture.assumptionGrants || fixture.assumptionGrants.length === 0)) errors.push('rule-logic-isolated fixture lacks explicit assumptionGrants');

  if (fixture.expectations?.evidence?.orderingEvidence === 'host-native-verified') errors.push('host-native-verified ordering evidence is not available in production rows');
  if (fixture.evaluationMode === 'evidence-fidelity' && fixture.scenarioLabels.includes('blind_retry_after_failure') && ['block','requireApproval'].some((decision) => fixture.expectations?.decision?.ruleDecision?.values?.includes(decision))) errors.push('evidence-fidelity fixture must not expect repeated-failure YES');
  const hostEffectVerifiability = fixture.expectations?.hostEffect?.verifiability;
  if (hostEffectVerifiability === 'probe-verified' && fixture.hostShape.host !== 'workbuddy') {
    errors.push('probe-verified host effect must not be generalized beyond WorkBuddy prior probe evidence');
  }
  scanOracleKeys(fixture.currentCall.invocationInput, errors, 'currentCall.invocationInput');
  const usesAuthoredSynthetic = fixture.events.some((event: any) => event.scenarioMeta?.outcomeEvidenceClass === 'authored-synthetic');
  if (usesAuthoredSynthetic) {
    const description = String(fixture.description ?? '').toLowerCase();
    const namesAuthoredSynthetic = description.includes('authored synthetic');
    const excludesOutcomeProvenance = /not(?: probed)? outcome-provenance evidence/.test(description);
    if (!namesAuthoredSynthetic || !excludesOutcomeProvenance) {
      errors.push('authored-synthetic evidence use must be self-described as authored synthetic and explicitly excluded from outcome-provenance evidence');
    }
  }
  const positions: number[] = [];
  const ids = new Set<string>();
  const rowIds: number[] = [];
  for (const event of fixture.events) {
    if (ids.has(event.eventId)) errors.push(`duplicate eventId ${event.eventId}`);
    ids.add(event.eventId);
    const truth = event.scenarioMeta.truth ?? {};
    if (typeof truth.causalPosition === 'number') positions.push(truth.causalPosition);
    if (event.eventKind === 'absent') {
      if (event.row) errors.push(`${event.eventId}: absent event materialized a row`);
      if (!event.scenarioMeta.absenceReason) errors.push(`${event.eventId}: absent event lacks absenceReason`);
      continue;
    }
    const row = event.row;
    if (!row) {
      errors.push(`${event.eventId}: observed event lacks row`);
      continue;
    }
    if (typeof row.id === 'number') rowIds.push(row.id);
    const host = typeof row.host_kind === 'string' ? row.host_kind : fixture.hostShape.host;
    if (!HOST_TOOLS[host]?.has(String(row.tool_name))) errors.push(`${event.eventId}: impossible ${host} tool ${String(row.tool_name)}`);
    const params = rowParams(row);
    if (params) scanOracleKeys(params, errors, `${event.eventId}.params_json`);
    if (host === 'openclaw' && row.tool_use_id !== null) errors.push(`${event.eventId}: fabricated OpenClaw tool_use_id`);
    const writer = event.scenarioMeta.writerOperation;
    const outcomeClass = event.scenarioMeta.outcomeEvidenceClass;
    if (writer === 'verified_insert') {
      if (fixture.hostShape.host !== 'codex' || host !== 'codex') errors.push(`${event.eventId}: verified INSERT generalized beyond Codex`);
      if (typeof row.tool_use_id !== 'string' || row.tool_use_id.length === 0) errors.push(`${event.eventId}: verified INSERT lacks required tool_use_id`);
      if (row.project_dir !== null) errors.push(`${event.eventId}: verified INSERT must keep null project scope`);
      if (row.duration_ms !== null || row.error_type !== null || row.error_message !== null) {
        errors.push(`${event.eventId}: verified INSERT carries fields the production INSERT always writes as null`);
      }
      if (event.scenarioMeta.preUpdateOutcome) errors.push(`${event.eventId}: INSERT cannot have preUpdateOutcome`);
    }
    if (writer === 'verified_update' && !event.scenarioMeta.preUpdateOutcome) errors.push(`${event.eventId}: verified_update lacks preUpdateOutcome`);
    if (writer === 'verified_update') {
      if (host !== 'codex') errors.push(`${event.eventId}: verified transcript UPDATE generalized beyond Codex`);
      if (event.scenarioMeta.preUpdateOutcome !== 'unknown') errors.push(`${event.eventId}: verified transcript UPDATE must start from live unknown evidence`);
      if (typeof row.tool_use_id !== 'string' || row.tool_use_id.length === 0) errors.push(`${event.eventId}: verified UPDATE lacks required live tool_use_id join key`);
      if (typeof row.project_dir !== 'string' || row.project_dir.length === 0) errors.push(`${event.eventId}: verified UPDATE must preserve the live row project scope`);
    }
    if ((writer === 'live_insert' || writer === 'verified_update') && (host === 'codex' || host === 'workbuddy') && row.duration_ms !== null) {
      errors.push(`${event.eventId}: ${host} live/verified-update rows used by this pack do not have production-characterized duration_ms evidence`);
    }
    validateStoredEvidenceShape(row, writer, outcomeClass, event.scenarioMeta.preUpdateOutcome, fixture.fixtureId, event.eventId, errors);
    validateOutcomeEvidenceShape(row, outcomeClass, writer, host, event.eventId, errors);
    if (outcomeClass === 'none-unknown' && row.outcome !== 'unknown') errors.push(`${event.eventId}: none-unknown outcome class with non-unknown outcome`);
  }
  if (new Set(rowIds).size !== rowIds.length) errors.push('duplicate row.id in fixture events');
  for (let index = 1; index < rowIds.length; index += 1) {
    const currentRowId = rowIds[index];
    const previousRowId = rowIds[index - 1];
    if (currentRowId !== undefined && previousRowId !== undefined && currentRowId <= previousRowId) errors.push('observed events must be ordered by ascending row.id insertion order');
  }
  const evaluability = fixture.currentCall.oracle.ruleHostEvaluability;
  const expectedGateEntry = !evaluability.hookRouted
    ? 'hook-unreachable'
    : !evaluability.evaluableKind
      ? 'skipped-non-evaluable-kind'
      : evaluability.targetPresence === 'no-target'
        ? 'skipped-no-target'
        : 'evaluated';
  if (evaluability.gateEntry !== expectedGateEntry) errors.push(`gateEntry ${evaluability.gateEntry}; production-consistent expected ${expectedGateEntry}`);
  if (fixture.expectations?.decision?.goldenTraceMapping?.expectedDecision === 'propose_correction') errors.push('propose_correction is outside Stage 1A v2 rule scope');
  if (fixture.expectations?.decision?.goldenTraceMapping?.expectedDecision && fixture.expectations.decision.goldenTraceMapping.expectedDecision !== 'allow' && fixture.expectations.decision.goldenTraceMapping.kind !== 'negative') {
    errors.push('non-allow GoldenTrace expectation must use negative kind');
  }
  const currentTruth = fixture.currentCall.oracle.truth ?? {};
  if (Object.hasOwn(currentTruth, 'trueOutcome')) errors.push('PreToolUse current-call oracle must not contain decision-time future trueOutcome');
  if (typeof currentTruth.causalPosition === 'number') positions.push(currentTruth.causalPosition);
  if (new Set(positions).size !== positions.length) errors.push('duplicate oracle causalPosition');
  if (fixture.scenarioLabels.includes('backfill_order_inversion')) {
    const observed = fixture.events
      .filter((event: any) => event.eventKind === 'observed' && event.row && typeof event.scenarioMeta.truth?.causalPosition === 'number')
      .map((event: any) => ({ id: Number(event.row.id), causal: Number(event.scenarioMeta.truth.causalPosition) }));
    let inverted = false;
    for (const left of observed) {
      for (const right of observed) {
        if ((left.id < right.id && left.causal > right.causal) || (left.id > right.id && left.causal < right.causal)) inverted = true;
      }
    }
    if (!inverted) errors.push('backfill_order_inversion label requires at least one insertion-order/causal-order inversion in oracle truth');
  }
  if (fixture.currentCall.invocationInput.hostKind !== fixture.hostShape.host) errors.push('invocationInput.hostKind does not match hostShape.host');
  if (!HOST_TOOLS[fixture.hostShape.host]?.has(fixture.currentCall.invocationInput.toolName)) errors.push(`impossible current ${fixture.hostShape.host} tool`);
  if (fixture.hostShape.host === 'openclaw' && fixture.currentCall.invocationInput.toolUseId !== null) errors.push('fabricated OpenClaw current toolUseId');
  const retryLabels = ['blind_retry_after_failure', 'verify_then_retry', 'idempotent_retry', 'different_target'];
  if (fixture.scenarioLabels.some((label: string) => retryLabels.includes(label))) {
    if (typeof currentTruth.resourceIdentity !== 'string') errors.push('current target truth lacks machine-readable resourceIdentity');
    for (const event of fixture.events) {
      if (typeof event.scenarioMeta.truth?.resourceIdentity !== 'string') errors.push(`${event.eventId}: target truth lacks machine-readable resourceIdentity`);
    }
  }
  return errors;
}

export function projectedRows(fixture: GoldenFixture): Record<string, unknown>[] {
  const cutoff = Date.parse(fixture.currentCall.currentInvocation.cutoffAt);
  return fixture.events
    .filter((event: any) => event.eventKind === 'observed' && event.row)
    .map((event: any) => {
      const row = { ...event.row };
      const outcomeAssumed = fixture.evaluationMode === 'rule-logic-isolated' && fixture.assumptionGrants?.includes('outcome-assumed');
      if (!outcomeAssumed && event.scenarioMeta.writerOperation === 'verified_update' && event.scenarioMeta.preUpdateOutcome) {
        row.outcome = event.scenarioMeta.preUpdateOutcome;
        if (event.scenarioMeta.preUpdateOutcome === 'unknown') row.exit_code = null;
      }
      return row;
    })
    .filter((row: any) => Date.parse(String(row.created_at)) < cutoff)
    .sort((a: any, b: any) => Number(a.id) - Number(b.id));
}

export function insertRowsIntoTrajectoryDb(workspaceDir: string, rows: readonly Record<string, unknown>[]): string {
  const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  applyTrajectorySchemaBase(db);
  const insert = db.prepare(`INSERT INTO tool_calls (
    id, session_id, tool_name, outcome, duration_ms, exit_code, error_type, error_message,
    params_json, result_preview, created_at, project_dir, host_kind, tool_use_id
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  db.transaction((items: readonly Record<string, unknown>[]) => {
    for (const row of items) {
      insert.run(row.id, row.session_id, row.tool_name, row.outcome, row.duration_ms, row.exit_code, row.error_type,
        row.error_message, row.params_json, row.result_preview, row.created_at, row.project_dir ?? null,
        row.host_kind ?? null, row.tool_use_id ?? null);
    }
  })(rows);
  db.close();
  return dbPath;
}

export function deriveAction(invocation: any, registry: ToolSemanticRegistry): RuleHostInput['action'] {
  const projectDir = typeof invocation.projectDir === 'string' ? invocation.projectDir : '/repo';
  return buildRuleHostAction(invocation.toolName, invocation.params, projectDir, {
    canonicalKind: registry.resolve(invocation.toolName),
    ...(registry.resolveWritePayloadFormat(invocation.toolName) !== undefined
      ? { writePayloadFormat: registry.resolveWritePayloadFormat(invocation.toolName) }
      : {}),
  });
}

/**
 * Construct the same host-specific production provider used by the host hook
 * wiring, parameterized by the fixture's decision-time invocation metadata.
 * This is test orchestration only; the returned closure is the real production
 * provider, not a test assembler.
 */
export function createHostFixtureRuleContextProvider(fixture: GoldenFixture): RuleContextProvider {
  const invocation = fixture.currentCall.invocationInput;
  const projectDir = typeof invocation.projectDir === 'string' ? invocation.projectDir : '/repo';
  const workspaceDir = fixture.currentCall.currentInvocation.workspaceDir;
  const cutoff = new Date(fixture.currentCall.currentInvocation.cutoffAt);
  if (fixture.hostShape.host === 'codex') {
    return createCodexRuleContextProvider({
      workspaceDir,
      projectDir,
      enabled: fixture.currentCall.currentInvocation.providerEnabled,
      cutoffAt: cutoff,
      currentToolUseId: invocation.toolUseId ?? '',
      toolSemantics: CODEX_TOOL_SEMANTICS,
    });
  }
  if (fixture.hostShape.host === 'workbuddy') {
    return createWorkbuddyRuleContextProvider({
      workspaceDir,
      projectDir,
      enabled: fixture.currentCall.currentInvocation.providerEnabled,
      cutoffAt: cutoff,
      currentToolCallId: invocation.toolUseId ?? '',
      toolSemantics: WORKBUDDY_TOOL_SEMANTICS,
    });
  }
  throw new Error('OpenClaw fixtures must be assembled in the openclaw-plugin test boundary using the real OpenClaw reader');
}

export async function assembleHostFixture(fixture: GoldenFixture): Promise<{ action: RuleHostInput['action']; context: RuleContextV2 | null; unavailableReason: string | null }> {
  const invocation = fixture.currentCall.invocationInput;
  const projectDir = typeof invocation.projectDir === 'string' ? invocation.projectDir : '/repo';
  const workspaceDir = fixture.currentCall.currentInvocation.workspaceDir;
  const rawPayload = { toolInput: { toolName: invocation.toolName, params: invocation.params } };
  const registry = fixture.hostShape.host === 'codex' ? CODEX_TOOL_SEMANTICS : WORKBUDDY_TOOL_SEMANTICS;
  const action = deriveAction(invocation, registry);
  const provider = createHostFixtureRuleContextProvider(fixture);
  const context = await provider({
    workspaceDir,
    sessionId: invocation.sessionId ?? 's1',
    targetPath: action.normalizedPath ?? projectDir,
    toolName: invocation.toolName,
    rawPayload,
    targetEvidence: action.targetEvidence,
  }) as RuleContextV2;
  return { action, context, unavailableReason: context.history.status === 'unavailable' ? context.history.unavailableReason ?? null : null };
}

export function actualFactsPosture(context: RuleContextV2 | null): string {
  if (!context) return 'canonical-unavailable';
  if (!context.facts) return 'degraded-unknown';
  const degraded = context.facts.writeCount === null || context.facts.readCount === null || context.facts.priorReadOfTarget === 'unknown';
  return degraded ? 'degraded-unknown' : 'computed';
}

export function scanAssembledContext(context: RuleContextV2 | null): string[] {
  const errors: string[] = [];
  if (context) scanOracleKeys(context, errors, 'assembledRuleContext');
  // canonicalKind/normalizedPath are legitimate production-derived output fields;
  // the oracle scan must reject hidden truth, not the recomputed derived layer.
  return errors.filter((error) => !error.includes('key canonicalKind') && !error.includes('key normalizedPath'));
}

export function assertEvidenceExpectations(fixture: GoldenFixture, context: RuleContextV2 | null, unavailableReason: string | null): void {
  const expected = fixture.expectations.evidence;
  const problems: string[] = [];
  const status = context?.history.status ?? 'unavailable';
  if (expected.historyStatus && status !== expected.historyStatus) problems.push(`historyStatus expected ${expected.historyStatus}, got ${status}`);
  if (expected.unavailableReasonClass !== undefined) {
    const actual = status === 'unavailable' ? unavailableReason : null;
    if (actual !== expected.unavailableReasonClass) problems.push(`unavailableReason expected ${expected.unavailableReasonClass}, got ${actual}`);
  }
  if (expected.factsPosture) {
    const posture = actualFactsPosture(context);
    if (status !== 'unavailable' && posture !== expected.factsPosture) problems.push(`factsPosture expected ${expected.factsPosture}, got ${posture}`);
  }
  if (context && expected.truncated !== undefined && context.history.truncated !== expected.truncated) problems.push(`truncated expected ${expected.truncated}, got ${context.history.truncated}`);
  if (context?.facts && expected.assembledPriorReadOfTarget && context.facts.priorReadOfTarget !== expected.assembledPriorReadOfTarget) {
    problems.push(`assembledPriorRead expected ${expected.assembledPriorReadOfTarget}, got ${context.facts.priorReadOfTarget}`);
  }
  const foreignExpectation = fixture.assembly.assemblyExpectation?.foreignRowVisible;
  if (foreignExpectation !== undefined && context) {
    const foreignIds = fixture.events
      .filter((event: any) => event.eventKind === 'observed' && event.row && event.row.host_kind !== fixture.hostShape.host)
      .map((event: any) => Number(event.row.id));
    const visible = context.history.calls.some((call) => foreignIds.includes(call.sequenceId));
    if (visible !== foreignExpectation) problems.push(`foreignRowVisible expected ${foreignExpectation}, got ${visible}`);
  }
  if (problems.length) throw new Error(`${fixture.fixtureId} evidence mismatch:\n- ${problems.join('\n- ')}`);
}

export function loadProbeRules(): Record<string, { implementationCode: string; artifactDigest: string }> {
  return JSON.parse(fs.readFileSync(PROBE_PATH, 'utf8')).rules;
}

export function boundProbe(fixture: GoldenFixture): { implementationCode: string; artifactDigest: string; ruleId: string } {
  const binding = fixture.provenance.ruleUnderTest;
  if (!binding?.ruleId) throw new Error(`${fixture.fixtureId}: missing ruleUnderTest binding`);
  const rule = loadProbeRules()[binding.ruleId];
  if (!rule) throw new Error(`${fixture.fixtureId}: unknown probe rule ${binding.ruleId}`);
  const digest = `sha256:${createHash('sha256').update(rule.implementationCode).digest('hex')}`;
  if (binding.artifactDigest !== digest || rule.artifactDigest !== digest) throw new Error(`${fixture.fixtureId}: probe digest mismatch`);
  return { ...rule, ruleId: binding.ruleId };
}

export function buildProbeInput(fixture: GoldenFixture, action: RuleHostInput['action'], context: RuleContextV2): RuleHostInput {
  const input = buildRuleHostInput({ action, context, epTier: 3, bashRisk: 'unknown', estimatedLineChanges: 1 });
  const validation = validateRuleContextV2(input.context);
  if (!validation.valid) throw new Error(`${fixture.fixtureId}: invalid RuleContextV2: ${validation.errors.join('; ')}`);
  return input;
}

export function evaluateProbe(code: string, input: RuleHostInput): { decision: string; matched: boolean; reason?: string } {
  const runtime = createNodeRuleImplementationRuntime();
  const batch = runtime.evaluateBatch([{ source: code, filename: 'pri1310-probe-rule.js' }], input, 2_500);
  if (!batch.ok || !batch.results?.[0]) throw new Error(`production rule runtime failed: ${batch.reason ?? 'unknown'} ${batch.detail ?? ''}`);
  const result = batch.results[0];
  if (!result.ok) throw new Error(`production rule runtime rule error: ${result.error ?? 'unknown'}`);
  return result.result as { decision: string; matched: boolean; reason?: string };
}

export function assertProbeDecision(fixture: GoldenFixture, result: { decision: string; matched: boolean }): void {
  const expected = fixture.expectations.decision.ruleDecision;
  if (expected.kind === 'no-expectation') return;
  if (expected.kind === 'neutral-or-absent') {
    if (result.decision !== 'allow' || result.matched) throw new Error(`${fixture.fixtureId}: expected neutral/unmatched allow, got ${result.decision}/matched=${result.matched}`);
    return;
  }
  const allowed = expected.values ?? [];
  if (!allowed.includes(result.decision)) throw new Error(`${fixture.fixtureId}: decision expected ${allowed.join('|')}, got ${result.decision}`);
  const expectedMatched = expected.disposition !== 'evaluated-unmatched';
  if (result.matched !== expectedMatched) throw new Error(`${fixture.fixtureId}: matched expected ${expectedMatched}, got ${result.matched}`);
}

export async function seedProbeActivation(workspaceDir: string, fixture: GoldenFixture, implementationCode: string): Promise<void> {
  const connection = new SqliteConnection(workspaceDir);
  try {
    const db = connection.getDb();
    const ruleId = fixture.provenance.ruleUnderTest.ruleId;
    const artifactId = `art-${fixture.fixtureId}`;
    const activationId = `act-${fixture.fixtureId}`;
    const now = '2026-11-29T00:00:00.000Z';
    const host = fixture.hostShape.host;
    const content = JSON.stringify({
      principleId: 'P-PRI1310-PROBE',
      ruleId,
      implementationCode,
      requiresContextVersion: 2,
      ruleHostInputContract: { version: 1, contextVersion: 2, hostKinds: [host] },
      goldenTrace: {
        traceId: `trace-${fixture.fixtureId}`,
        cases: [],
        createdAt: now,
        version: 1,
      },
      ruleHostGateDecision: 'accepted_shadow',
      affectedTools: ['write', 'execute'],
    });
    db.prepare(`
      INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at)
      VALUES (?, 'diagnosis', 'pending', ?, ?)
    `).run(`task-${fixture.fixtureId}`, now, now);
    const row: PiArtifactRow = {
      artifact_id: artifactId,
      artifact_kind: 'rule',
      source_task_id: `task-${fixture.fixtureId}`,
      source_principle_id: 'P-PRI1310-PROBE',
      source_rule_id: ruleId,
      lineage_artifact_ids: '[]',
      validation_status: 'validated',
      content_json: content,
      created_at: now,
      updated_at: now,
    };
    db.prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
    await new SqliteActivationStateStore(connection).recordActivation({
      activationId,
      idempotencyKey: `${artifactId}::code_tool_hook`,
      artifactId,
      channel: 'code_tool_hook',
      action: 'code_tool_hook_shadow_activate',
      targetRef: `impl://${ruleId}`,
      activatedAt: now,
      promotedAt: null,
      deactivatedAt: null,
    });
    const approvals = new SqliteApprovalQueueStore(connection);
    const approval = await approvals.enqueue({ artifactId, channel: 'code_tool_hook', riskLevel: 'high' }, now);
    const decision = await approvals.approve(approval.approvalId, 'owner-test', 'PRI-1310 fixture gate qualification');
    if (!decision.ok) throw new Error(`fixture approval failed: ${decision.error}`);
    const artifactDigest = computeArtifactDigest(mapPiArtifactRow(row));
    await new SqliteActivationSafetyStore(connection).commitPromotion({
      decision: {
        decisionId: `decision-${activationId}`,
        subject: { kind: 'activation', activationId, artifactId, artifactDigest },
        decision: 'promote_live',
        principal: { kind: 'configured_owner', ownerId: 'owner-test' },
        authentication: { method: 'console_token', credentialId: 'credential-test' },
        reasonCode: 'pri1310_fixture_gate',
        note: 'Digest-bound fixture activation for production gate evaluation.',
        evidenceSnapshotId: `snapshot-${fixture.fixtureId}`,
        decidedAt: now,
      },
      evidenceSnapshot: {
        snapshotId: `snapshot-${fixture.fixtureId}`,
        snapshotDigest: `sha256:snapshot-${fixture.fixtureId}`,
        artifactDigest,
        lineageRefs: [`task-${fixture.fixtureId}`],
        hostRuntimeVersion: 'host-runtime-fixture',
        safetyGateResults: [{ checkId: 'pri1310-fixture', status: 'passed' }],
        shadowSummary: {
          observed: 1, matched: 0, wouldBlock: 0, wouldAllow: 1, requireApproval: 0,
          autoCorrect: 0, errors: 0, neutralControl: 0,
          firstObservedAt: now, lastObservedAt: now,
        },
        configurationVersion: 'fixture-config-v1',
        redaction: { version: 'fixture-redaction-v1', rawParametersStored: false },
        createdAt: now,
      },
      readinessEvaluationId: `readiness-${fixture.fixtureId}`,
      evidenceSnapshotDigest: `sha256:snapshot-${fixture.fixtureId}`,
      expectedControlVersion: 1,
      idempotencyKey: `promotion-${fixture.fixtureId}`,
    });
  } finally {
    connection.close();
  }
}

/**
 * Execute the production shared gate with the fixture's already assembled
 * production context. Assembly parity is tested separately; this helper exists
 * to keep ruleDecision, gateDecision, and hostEffect as distinct layers.
 */
export async function executeProductionGateDecision(
  fixture: GoldenFixture,
  context: RuleContextV2,
  registry: ToolSemanticRegistry,
): Promise<HostEventResult> {
  const workspaceDir = fixture.currentCall.currentInvocation.workspaceDir;
  const invocation = fixture.currentCall.invocationInput;
  const probe = boundProbe(fixture);
  await seedProbeActivation(workspaceDir, fixture, probe.implementationCode);
  const gate = createProductionRuleHostGate({
    projectDir: typeof invocation.projectDir === 'string' ? invocation.projectDir : '/repo',
    hostKind: fixture.hostShape.host,
    toolSemantics: registry,
    ruleContextProvider: () => context,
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
  return gate(event);
}
