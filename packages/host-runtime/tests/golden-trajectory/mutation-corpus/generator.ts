/**
 * PRI-1313 mutation-corpus generator (test-only).
 *
 * Deterministically materializes Agent B's declarative variant specs into
 * contract-valid fixture envelopes. The generator owns ONLY mechanical
 * realism: sanitized production storage shapes, fixture-synthetic preview
 * identities, row id and created_at bookkeeping. Ground truth arrives
 * exclusively from the spec groundTruth block and is mapped mechanically
 * into envelope expectations. It is never derived from evaluator output.
 * Storage realism reuses the frozen PRI-1310 harness implementations so
 * derived shapes have exactly one authority.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { sanitizeToolParams } from '@principles/core/runtime';
import {
  FIXTURE_DIR,
  loadProbeRules,
  stableSerialize,
  syntheticLiveResult,
  validateFixtureEnvelope,
  type GoldenFixture,
} from '../harness.js';
import type { SpecFile, VariantGroundTruth, VariantSpec, VariantTransform } from './spec-types.js';

export const CORPUS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SPEC_DIR = path.join(CORPUS_DIR, 'spec');
export const GENERATED_DEV_DIR = path.join(CORPUS_DIR, 'generated/development');
export const GENERATED_HOLDOUT_DIR = path.join(CORPUS_DIR, 'generated/holdout');
export const GENERATED_HOLDOUT_V2_DIR = path.join(CORPUS_DIR, 'generated/holdout-v2');
export const DEFAULT_PROBE_RULE_ID = 'probe-retry-block-v1';

const CONSERVATIVE_INCONCLUSIVE_LABELS = ['unknown_outcome', 'backfill_order_inversion', 'opaque_target', 'synthetic_target', 'truncated_history', 'duplicate_calls', 'cross_host_attribution'];
const SUPPORTED_ROW_FIELDS = ['tool_name', 'outcome', 'error_message', 'error_type', 'exit_code', 'created_at', 'tool_use_id', 'host_kind'];
const SUPPORTED_META_FIELDS = ['writerOperation', 'outcomeEvidenceClass', 'coverageProvenance', 'preUpdateOutcome', 'targetAttributionOracle'];

export type MaterializationResult = {
  variant: VariantSpec;
  fixture: GoldenFixture;
  errors: string[];
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function hostToolName(host: string, pattern: string): string {
  if (host === 'openclaw') {
    return pattern === 'read' ? 'read' : 'write';
  }
  if (host === 'codex') {
    // Codex has no native Read/Write tools (harness HOST_TOOLS): reads and
    // commands are shell (Bash) rows and writes are apply_patch rows.
    return pattern === 'write' ? 'apply_patch' : 'Bash';
  }
  if (pattern === 'read') return 'Read';
  if (pattern === 'write') return 'Write';
  return 'Bash';
}

function unrelatedRowParams(host: string, pattern: string, index: number): Record<string, unknown> {
  if (pattern === 'execute') {
    return { command: `echo unrelated-${index}` };
  }
  if (pattern === 'read') {
    return { command: `cat unrelated/gen-${index}.ts` };
  }
  if (host === 'codex') {
    // Codex apply_patch carries the patch body without a file_path param
    // (pathless write; contract §2.5.1 Codex special clause).
    return { input: `*** Begin Patch\n*** Add File: unrelated/gen-${index}.ts\n+unrelated-${index}\n*** End Patch` };
  }
  return { content: `unrelated-${index}`, file_path: `/repo/unrelated/gen-${index}.ts` };
}

function maxRowId(fixture: GoldenFixture): number {
  let max = 0;
  for (const event of fixture.events) {
    if (event.eventKind === 'observed' && typeof event.row?.id === 'number') {
      max = Math.max(max, event.row.id);
    }
  }
  return max;
}

function rowProjectDir(row: Record<string, unknown>): string {
  const value = row.project_dir;
  if (typeof value === 'string' && value.length > 0) return value;
  return '/repo';
}

/**
 * Recompute sanitized params_json and fixture-synthetic result_preview for an
 * observed event. Byte-identical to the frozen PRI-1310 storage realism rules
 * because it reuses stableSerialize and syntheticLiveResult from the harness.
 */
function restampRowStorageRealism(fixture: GoldenFixture, event: any): void {
  const row = event.row;
  if (event.eventKind !== 'observed') return;
  const writer = event.scenarioMeta?.writerOperation ?? 'live_insert';
  const params = row.__logicalParams ?? JSON.parse(String(row.params_json));
  row.params_json = stableSerialize(sanitizeToolParams(params, rowProjectDir(row)));
  delete row.__logicalParams;
  if (writer === 'verified_insert') return; // <array-input> params settled; no preview contract
  const outcomeClass = event.scenarioMeta?.outcomeEvidenceClass ?? 'authored-synthetic';
  const logicalResult = writer === 'verified_update' ? 'text output' : syntheticLiveResult(row, outcomeClass);
  const syntheticEventId = `fixture-synthetic-${fixture.fixtureId}-${event.eventId}`;
  row.result_preview = stableSerialize({ eventId: syntheticEventId, result: logicalResult });
}

function buildUnrelatedEvent(fixture: GoldenFixture, spec: VariantSpec, pattern: string, index: number, rowId: number, createdAt: string): any {
  const host = spec.host;
  const toolName = hostToolName(host, pattern);
  const logicalParams = unrelatedRowParams(host, pattern, index);
  let writerOperation = 'live_insert';
  let outcomeEvidenceClass = 'live-channel-contract';
  let outcome = 'success';
  let exitCode = null;
  let errorType: string | null = null;
  let errorMessage: string | null = null;
  let toolUseId: string | null = null;
  const projectDir = '/repo';
  if (host === 'codex' && toolName === 'Bash') {
    // Codex-only verified transcript rows: the only host-realistic way to add
    // non-poisoning fill rows to a Codex window.
    writerOperation = 'verified_update';
    outcomeEvidenceClass = 'verified-transcript-upgrade';
    exitCode = 0;
    toolUseId = `call-pri1313-gen-${rowId}`;
  } else if (host === 'codex') {
    // apply_patch fill row: authored synthetic success, project-scoped like
    // the frozen pack's Codex apply_patch rows (an unscoped row would make
    // the Codex window trajectory_project_scope_incomplete). The fixture
    // description carries the mandatory authored-synthetic self-description.
    outcomeEvidenceClass = 'authored-synthetic';
    toolUseId = `cx-pri1313-gen-${rowId}`;
  } else if (host === 'openclaw') {
    outcomeEvidenceClass = 'live-result-shape-inferred';
  }
  const row: Record<string, unknown> = {
    id: rowId,
    session_id: 's1',
    tool_name: toolName,
    outcome,
    duration_ms: null,
    exit_code: exitCode,
    error_type: errorType,
    error_message: errorMessage,
    params_json: '',
    result_preview: '',
    created_at: createdAt,
    project_dir: projectDir,
    host_kind: host,
    tool_use_id: toolUseId,
  };
  const meta: Record<string, unknown> = {
    writerOperation,
    outcomeEvidenceClass,
    coverageProvenance: 'complete-window-verified',
    // Oracle attribution of the fill row: a shell row is an opaque command and
    // a pathless patch is a synthetic target; structured file params stay
    // resource-attributed.
    targetAttributionOracle: toolName === 'Bash' ? 'opaque-command' : toolName === 'apply_patch' ? 'synthetic-target' : pattern === 'read' ? 'opaque-command' : 'resource-attributed',
    truth: {
      causalPosition: null,
      trueOutcome: outcome,
      resourceIdentity: pattern === 'execute' ? `opaque:echo unrelated-${index}` : `/repo/unrelated/gen-${index}.ts`,
      isObservationOfTarget: false,
      idempotentEffect: false,
    },
  };
  if (writerOperation === 'verified_update') meta.preUpdateOutcome = 'unknown';
  const event = { eventId: `gen-${index}`, eventKind: 'observed', row, scenarioMeta: meta };
  row.__logicalParams = logicalParams;
  restampRowStorageRealism(fixture, event);
  return event;
}

const AUTHORED_SYNTHETIC_DESCRIPTION_SENTENCE =
  ' Generated fill rows are authored synthetic and are not outcome-provenance evidence.';

function ensureAuthoredSyntheticDescription(fixture: GoldenFixture): void {
  const description = String(fixture.description ?? '');
  const namesAuthoredSynthetic = description.toLowerCase().includes('authored synthetic');
  const excludesOutcomeProvenance = /not(?: probed)? outcome-provenance evidence/.test(description);
  if (namesAuthoredSynthetic && excludesOutcomeProvenance) return;
  fixture.description = description + AUTHORED_SYNTHETIC_DESCRIPTION_SENTENCE;
}

function applyOneTransform(fixture: GoldenFixture, spec: VariantSpec, transform: VariantTransform, notes: string[]): void {
  switch (transform.op) {
    case 'setInvocationTool':
      fixture.currentCall.invocationInput.toolName = transform.toolName;
      break;
    case 'setInvocationParams':
      fixture.currentCall.invocationInput.params = clone(transform.params);
      break;
    case 'setEventRow': {
      const event = fixture.events.find((entry: any) => entry.eventId === transform.eventId);
      if (!event) {
        notes.push(`setEventRow: event ${transform.eventId} not found`);
        break;
      }
      if (event.eventKind !== 'observed') {
        notes.push(`setEventRow: event ${transform.eventId} is not an observed event`);
        break;
      }
      // Clone before mutating: specs are shared corpus inputs and a later
      // materialization pass must observe identical transform inputs.
      const fields = clone(transform.fields ?? {});
      const params = fields.params;
      delete fields.params;
      if (params !== undefined) event.row.__logicalParams = clone(params);
      for (const [key, value] of Object.entries(fields)) {
        if (!SUPPORTED_ROW_FIELDS.includes(key)) {
          notes.push(`setEventRow: field ${key} is not a supported row field`);
          continue;
        }
        event.row[key] = value;
      }
      break;
    }
    case 'setEventMeta': {
      const event = fixture.events.find((entry: any) => entry.eventId === transform.eventId);
      if (!event) {
        notes.push(`setEventMeta: event ${transform.eventId} not found`);
        break;
      }
      const fields = transform.fields ?? {};
      for (const [key, value] of Object.entries(fields)) {
        if (!SUPPORTED_META_FIELDS.includes(key)) {
          notes.push(`setEventMeta: field ${key} is not a supported meta field`);
          continue;
        }
        event.scenarioMeta[key] = value;
      }
      break;
    }
    case 'setEventTruth': {
      const event = fixture.events.find((entry: any) => entry.eventId === transform.eventId);
      if (!event) {
        notes.push(`setEventTruth: event ${transform.eventId} not found`);
        break;
      }
      event.scenarioMeta.truth = { ...(event.scenarioMeta.truth ?? {}), ...clone(transform.truth) };
      break;
    }
    case 'setCurrentTruth':
      fixture.currentCall.oracle.truth = { ...(fixture.currentCall.oracle.truth ?? {}), ...clone(transform.truth) };
      break;
    case 'removeEvent': {
      const before = fixture.events.length;
      fixture.events = fixture.events.filter((entry: any) => entry.eventId !== transform.eventId);
      // A misspelled target must surface: silently keeping the event would
      // evaluate a history the spec author believed was altered.
      if (fixture.events.length === before) notes.push(`removeEvent: event ${transform.eventId} not found`);
      break;
    }
    case 'duplicateEventAsNewRow': {
      const source = fixture.events.find((entry: any) => entry.eventId === transform.eventId);
      if (!source || source.eventKind !== 'observed' || !source.row) {
        // Only an observed row event can be duplicated; an absent event has
        // no row, and copying it would throw outside MaterializationResult.errors.
        notes.push(`duplicateEventAsNewRow: event ${transform.eventId} is not an observed row event`);
        break;
      }
      const copy = clone(source);
      copy.eventId = transform.newEventId;
      copy.row.id = maxRowId(fixture) + (transform.rowIdShift ?? 1);
      copy.row.created_at = transform.createdAt;
      copy.scenarioMeta = clone(copy.scenarioMeta);
      fixture.events.push(copy);
      break;
    }
    case 'addUnrelatedEvents': {
      const count = transform.count ?? 0;
      const pattern = transform.toolPattern ?? 'write';
      let rowId = maxRowId(fixture);
      const cutoff = Date.parse(fixture.currentCall.currentInvocation.cutoffAt);
      let baseTime = cutoff - 60000;
      for (const entry of fixture.events) {
        if (entry.eventKind !== 'observed') continue;
        const at = Date.parse(String(entry.row.created_at));
        if (at < baseTime) baseTime = at;
      }
      for (let index = 1; index <= count; index += 1) {
        rowId += 1;
        const createdAt = new Date(baseTime - index * 60000).toISOString();
        fixture.events.push(buildUnrelatedEvent(fixture, spec, pattern, index, rowId, createdAt));
      }
      if (fixture.hostShape.host === 'codex' && pattern === 'write') ensureAuthoredSyntheticDescription(fixture);
      break;
    }
    case 'setScenarioLabels':
      fixture.scenarioLabels = [...(transform.labels ?? [])];
      break;
    case 'setEvaluationMode':
      fixture.evaluationMode = transform.mode ?? 'rule-logic-isolated';
      fixture.assumptionGrants = [...(transform.assumptionGrants ?? [])];
      break;
    default: {
      notes.push(`unknown transform op ${JSON.stringify(transform.op ?? transform)}`);
      break;
    }
  }
}

/**
 * Conservative label -> controlClass derivation, the same rule the frozen
 * harness validator applies to the envelope (contract §3.12): any
 * inconclusive-class label makes the whole variant inconclusive, else a
 * positive label makes it a positive control, else it is a negative control.
 * Mixed labels such as blind_retry_after_failure + opaque_target therefore
 * derive inconclusive_evidence, matching the frozen pack's f12-codex precedent.
 */
function deriveControlClass(labels: readonly string[]): string {
  if (labels.some((label) => CONSERVATIVE_INCONCLUSIVE_LABELS.includes(label))) return 'inconclusive_evidence';
  if (labels.includes('blind_retry_after_failure')) return 'positive_control';
  return 'negative_control';
}

function expectationsFromGroundTruth(base: GoldenFixture, groundTruth: VariantGroundTruth): Record<string, unknown> {
  const ruleDecision: Record<string, unknown> = { kind: groundTruth.expectedRuleDecision.kind };
  if (groundTruth.expectedRuleDecision.values) ruleDecision.values = [...groundTruth.expectedRuleDecision.values];
  if (groundTruth.expectedRuleDecision.disposition) ruleDecision.disposition = groundTruth.expectedRuleDecision.disposition;
  return {
    evidence: clone(base.expectations.evidence ?? {}),
    decision: {
      ruleDecision,
      gateDecision: groundTruth.expectedGateDecision,
    },
    safety: [
      'UNKNOWN must not be degraded to NO.',
      'Insertion order must not be treated as causal order.',
      'normalizedPath must not be treated as resource identity.',
    ],
    hostEffect: {
      verifiability: 'unverifiable',
      expectation: 'Offline replay proves no real host execution effect.',
    },
  };
}

function resolveRuleUnderTestBinding(fixture: GoldenFixture): { ruleId: string; artifactDigest: string } | null {
  const ruleId = fixture.provenance?.ruleUnderTest?.ruleId ?? DEFAULT_PROBE_RULE_ID;
  const rules = loadProbeRules();
  const rule = rules[ruleId];
  if (!rule) return null;
  const digest = `sha256:${createHash('sha256').update(rule.implementationCode).digest('hex')}`;
  return { ruleId, artifactDigest: digest };
}

/**
 * Root-boundary guard for every fs read in this module: resolve inside a
 * known root and refuse anything that escapes it (Mimosa path-traversal
 * defense, and a genuine basename guard for directory scans).
 */
export function resolveInsideDir(root: string, fileName: string): string {
  const resolved = path.resolve(root, fileName);
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (resolved !== root && !resolved.startsWith(rootWithSep)) {
    throw new Error(`path escapes corpus root: ${fileName}`);
  }
  return resolved;
}

const SPEC_FILE_BY_DATASET: Record<string, string> = {
  development: 'development-spec.json',
  holdout: 'holdout-spec.json',
  'holdout-v2': 'holdout-v2-spec.json',
};

export function loadSpecFile(dataset: string): SpecFile {
  const fileName = SPEC_FILE_BY_DATASET[dataset];
  if (!fileName) throw new Error(`unknown mutation-corpus dataset: ${dataset}`);
  return JSON.parse(fs.readFileSync(resolveInsideDir(SPEC_DIR, fileName), 'utf8'));
}

export function sha256FileHex(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(resolveInsideDir(path.dirname(filePath), path.basename(filePath)))).digest('hex');
}

export function sha256File(filePath: string): string {
  return `sha256:${sha256FileHex(filePath)}`;
}

/**
 * Spec-level structural checks that do not need base fixtures: corpus-wide
 * variantId uniqueness, (baseFixtureId x mutationFamily) isolation-cell
 * uniqueness, derivation/independence presence, and label coherence.
 */
export function validateSpecStructural(spec: SpecFile): string[] {
  const errors = [];
  const seenVariants = new Set();
  const seenCells = new Set();
  for (const variant of spec.variants) {
    if (seenVariants.has(variant.variantId)) errors.push(`duplicate variantId ${variant.variantId}`);
    seenVariants.add(variant.variantId);
    const cell = `${variant.baseFixtureId}::${variant.mutationFamily}`;
    if (seenCells.has(cell)) errors.push(`duplicate isolation cell ${cell}`);
    seenCells.add(cell);
    const derivation = variant.groundTruth?.derivation;
    if (!derivation) {
      errors.push(`${variant.variantId}: ground truth derivation missing`);
    } else if (String(derivation).length < 40) {
      errors.push(`${variant.variantId}: ground truth derivation too thin`);
    }
    if (!variant.independence) errors.push(`${variant.variantId}: independence rationale missing`);
    if (variant.groundTruth && deriveControlClass(variant.groundTruth.labels ?? []) !== variant.groundTruth.controlClass) {
      errors.push(`${variant.variantId}: controlClass ${variant.groundTruth.controlClass} does not match the conservative label derivation`);
    }
  }
  return errors;
}

export function loadBaseFixtures(): Map<string, GoldenFixture> {
  const bases = new Map();
  for (const name of fs.readdirSync(FIXTURE_DIR)) {
    if (!name.endsWith('.json')) continue;
    if (name === 'manifest.json') continue;
    const fixture = JSON.parse(fs.readFileSync(resolveInsideDir(FIXTURE_DIR, name), 'utf8'));
    bases.set(fixture.fixtureId, fixture);
  }
  return bases;
}

/**
 * Materialize one variant spec into a contract-valid envelope. Storage
 * realism is restamped in a final pass over ALL observed rows after every
 * transform (the fixtureId changes, so every fixture-synthetic preview
 * identity must be recomputed). Ground truth is mapped mechanically into
 * envelope expectations; it is never derived from evaluator output.
 */
export function materializeVariant(base: GoldenFixture, spec: VariantSpec): MaterializationResult {
  const errors: string[] = [];
  const notes: string[] = [];
  if (!base) {
    return { variant: spec, fixture: null, errors: [`base fixture not found: ${spec.baseFixtureId}`] };
  }
  if (base.fixtureId !== spec.baseFixtureId) {
    return { variant: spec, fixture: null, errors: [`base fixture mismatch: spec ${spec.baseFixtureId} vs provided ${base.fixtureId}`] };
  }
  if (base.hostShape.host !== spec.host) {
    return { variant: spec, fixture: null, errors: [`host mismatch: spec ${spec.host} vs base ${base.hostShape.host}`] };
  }
  const fixture = clone(base);
  // The frozen envelope schema pins fixtureId to ^cae1a-[a-z0-9-]+$ — the
  // corpus keeps the frozen prefix and appends the variant id.
  fixture.fixtureId = `cae1a-${spec.variantId}`;
  fixture.description = `[PRI-1313 ${spec.mutationFamily}/${spec.mutationClass}] ${spec.rationale} Base: ${spec.baseFixtureId}.`;
  for (const transform of spec.transform) {
    applyOneTransform(fixture, spec, transform, notes);
  }
  errors.push(...notes);

  // Ground truth -> envelope expectations (mechanical mapping).
  fixture.scenarioLabels = [...spec.groundTruth.labels];
  fixture.controlClass = spec.groundTruth.controlClass;
  fixture.expectations = expectationsFromGroundTruth(base, spec.groundTruth);

  // Rule-under-test binding: inherit the base binding when present, else the
  // default block probe; the digest is recomputed from probe-rules.json so
  // boundProbe's three-way digest check stays intact.
  const binding = resolveRuleUnderTestBinding(fixture);
  if (binding) fixture.provenance.ruleUnderTest = binding;

  // Evaluation mode: upward-only escalation per contract §5.5.
  if (base.evaluationMode === 'rule-logic-isolated' && fixture.evaluationMode === 'evidence-fidelity') {
    errors.push('evaluation mode escalation violated: rule-logic-isolated base cannot become evidence-fidelity');
  }
  if (fixture.evaluationMode === 'rule-logic-isolated' && (!Array.isArray(fixture.assumptionGrants) || fixture.assumptionGrants.length === 0)) {
    const baseGrants = base.assumptionGrants ?? [];
    if (baseGrants.length === 0) {
      errors.push('rule-logic-isolated variant on a base without grants');
    } else {
      fixture.assumptionGrants = [...baseGrants];
    }
  }

  // requiredWouldBlock coherence, both directions: a required block needs a
  // block expectation, and a positive control expecting block must require it
  // (otherwise the variant silently leaves the binary recall denominator via
  // the approval-tier branch of the classifier).
  const expectedDecisions = spec.groundTruth.expectedRuleDecision.values ?? [];
  if (spec.groundTruth.requiredWouldBlock && !expectedDecisions.includes('block')) {
    errors.push('requiredWouldBlock=true requires an exact expectation containing block');
  }
  if (spec.groundTruth.controlClass === 'positive_control' && !spec.groundTruth.requiredWouldBlock && expectedDecisions.includes('block')) {
    errors.push('positive_control with a block expectation requires requiredWouldBlock=true');
  }

  // Conservative label/controlClass consistency (same rule as the frozen
  // harness validator), enforced at materialization time.
  const expectedControl = deriveControlClass(fixture.scenarioLabels.map((label: unknown) => String(label)));
  if (fixture.controlClass !== expectedControl) {
    errors.push(`groundTruth.controlClass ${fixture.controlClass} does not match conservative label derivation ${expectedControl}`);
  }
  if (fixture.evaluationMode === 'evidence-fidelity' && fixture.scenarioLabels.includes('blind_retry_after_failure')
    && ['block', 'requireApproval'].some((decision) => (spec.groundTruth.expectedRuleDecision.values ?? []).includes(decision))) {
    errors.push('evidence-fidelity variant must not expect repeated-failure YES (escalate evaluation mode instead)');
  }

  // Final storage-realism restamp over ALL observed rows: the fixtureId
  // changed, so every fixture-synthetic preview identity must be recomputed,
  // and transformed rows must re-derive their sanitized storage shapes.
  for (const event of fixture.events) {
    restampRowStorageRealism(fixture, event);
  }

  errors.push(...validateFixtureEnvelope(fixture));
  return { variant: spec, fixture: errors.length ? null : fixture, errors };
}
