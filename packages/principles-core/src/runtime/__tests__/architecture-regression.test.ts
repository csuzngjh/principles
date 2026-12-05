/**
 * Architecture regression guard — verifies critical PRI-12/13/14/15/16/28
 * module boundaries are present and exportable.
 *
 * Add entries here whenever a new service/read-model boundary is established.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as fsSync from 'fs';
import * as pathSync from 'path';

// ── Source-file existence ──────────────────────────────────────────────────

const REQUIRED_SOURCE_FILES = [
  'pain-to-principle-service.ts',
  'pain-chain-read-model.ts',
  // PRI-1068 (SPEC-PD-AGENT-CAPABILITY-API-001 v0.5): pain-recall read model
  // migrated from pd-cli services + the od-a-v1 capability facade.
  'pain-recall-read-model.ts',
  'pain-recall-capability.ts',
  'pain-signal-bridge.ts',
  'pain-signal-runtime-factory.ts',
  'pain-signal-observability.ts',
  'pruning-read-model.ts',
  // PRI-28
  'operator-health-read-model.ts',
  'candidate-audit.ts',
  // PRI-42
  'internalization/rule-host-contracts.ts',
  'internalization/rule-host-helpers.ts',
  'internalization/index.ts',
  // PRI-480 (RuleContext v2 — Phase 1 Core ABI)
  'internalization/rule-context-v2.ts',
  // PRI-43
  'internalization/internalization-route.ts',
  // PRI-44
  'internalization/template-generator.ts',
  'internalization/rule-code-validator.ts',
  'internalization/compile-result.ts',
  // PRI-45
  'internalization/rule-host-evaluator.ts',
  'internalization/rule-host-adapter.ts',
  // PRI-51
  'types/principle-enums.ts',
  'types/principle-schema.ts',
  'types/artifact-lineage.ts',
  'types/replay-types.ts',
  'types/index.ts',
  'internalization/lifecycle-types.ts',
  // PRI-52
  'internalization/lifecycle-metrics.ts',
  // PRI-53
  'internalization/deprecated-readiness.ts',
  // PRI-54
  'internalization/routing-policy.ts',
  // PRI-56
  'internalization/lifecycle-datasource.ts',
  'internalization/lifecycle-read-model.ts',
  // PRI-61
  'internalization/peer-runner-contracts.ts',
  'internalization/internalization-job-graph.ts',
  // PRI-62
  'internalization/internalization-task-guards.ts',
  'internalization/internalization-state-machine.ts',
  // PRI-65
  'internalization/pitask-metadata.ts',
  // PRI-67
  'internalization/dreamer-output.ts',
  'internalization/dreamer-runner.ts',
  // PRI-109
  'internalization/scribe-output.ts',
  'internalization/scribe-runner.ts',
  // PRI-111
  'internalization/artificer-output.ts',
  'internalization/artificer-runner.ts',
  // PRI-EVAL
  'internalization/evaluator-output.ts',
  'internalization/evaluator-runner.ts',
  'internalization/evaluator-prompt-builder.ts',
  // PRI-RR
  'internalization/rollout-reviewer-output.ts',
  'internalization/rollout-reviewer-runner.ts',
  'internalization/rollout-reviewer-prompt-builder.ts',
  // PRI-74 (follow-up to PRI-75 Phase 3)
  '../prompt-builder/routing-guidance.ts',
  // PRI-81 Phase B
  '../prompt-builder/focus-compression.ts',
  // GFI kernel deleted in GFI-COMPLETE-REMOVAL-001 (PRI-76/78/82 guards retired).
  // PRI-84
  'internalization/pi-artifact.ts',
  'internalization/pi-artifact-store.ts',
  // PRI-115
  'golden-trace-replay-validator.ts',
  // PRI-172
  'internalization/refiner-sandbox-wrapper.ts',
  // PRI-173
  'internalization/refiner-rulehost-gate.ts',
  // RuleHost MVP Activation (PRI-421..428, ADR-0014 Amendment 2026-06-17)
  'internalization/adversarial-case.ts',
  'internalization/adversarial-feedback.ts',
  // PRI-485 Phase 6: v2 adversarial case generator (pure logic)
  'internalization/v2-adversarial-cases.ts',
  'internalization/artificer-prompt-builder.ts',
  'adversarial-loop.ts',
  // Phase 2 migration: evolution types (PRI-770 narrowed: dead Points/Tier
  // surface and the evolution/index.ts barrel removed; live loop types stay)
  'evolution/evolution-types.ts',
  // Phase 2 migration: correction types
  'correction/correction-types.ts',
  'correction/index.ts',
  // Phase 2 migration: types directory (PRI-770: dead queue-types.ts removed)
  'types/hygiene-types.ts',
  'types/event-types.ts',
  'types/event-payload.ts',
  'types/pain-signal.ts',
  'types/pd-task-types.ts',
  // Phase 2 migration: principle-tree data structures
  'types/principle-dependency.ts',
  'types/principle-value-metrics.ts',
  'types/principle-lifecycle-event.ts',
  'types/principle-tree-store.ts',
  // PRI-140
  'store/sqlite-connection.ts',
  // PRI-139
  'l1-hard-cap.ts',
  // PRI-142
  'internalization/intake-to-internalization-bridge.ts',
  // PRI-144
  'activation/activation-types.ts',
  'activation/activation-dispatcher.ts',
  'activation/low-risk-writers.ts',
  'activation/index.ts',
  // PRI-145
  'activation/approval-queue.ts',
  'activation/memory-approval-store.ts',
  'activation/sqlite-approval-store.ts',
  // PRI-189
  'store/trajectory/source-trace-locator.ts',
  'store/trajectory/sqlite-source-trace-locator.ts',
  // PRI-190
  'full-trace-contract.ts',
  // PRI-191/192/193 modules removed (PRI-770): trace-refiner(.agent) and
  // golden-trace-candidate-builder had zero production consumers; the replay
  // validator above stays (principle-compiler consumes it).
  // PRI-149 Tier 2
  'recovery-sweep-service.ts',
  // PRI-146
  'activation/writers/rule-host-writer.ts',
  'activation/writers/index.ts',
  // PRI-295
  'activation/prompt-activation-reader-contract.ts',
  // PRI-215
  'synthetic-baseline.ts',
  // PRI-239
  'feature-flags/feature-flag-contract.ts',
  'feature-flags/index.ts',
  // PRI-367
  'core-principles/core-principle-registry.ts',
  'core-principles/index.ts',
  // PRI-285: MVP seed feedback channel — privacy-preserving report contract.
  // Pure logic only; no I/O. Server I/O lives in pd-console under
  // <workspace>/.pd/feedback/drafts/. No automatic upload.
  'feedback/feedback-types.ts',
  'feedback/internal-guards.ts',
  'feedback/redact-sensitive.ts',
  'feedback/render-markdown.ts',
  'feedback/render-github-url.ts',
  'feedback/privacy-preview.ts',
  'feedback/safe-stringify.ts',
  'feedback/create-report.ts',
  // Slice 1 (PRI-543): deterministic fingerprint for feedback dedup/clustering.
  'feedback/fingerprint.ts',
  'feedback/index.ts',
  // Anonymous Product Telemetry v1 (PRI-595~603, ADR-0021): pure contract —
  // daily unlinkable identity derivation + strict snapshot schema/validator
  // + privacy guard. No I/O; readers/exporter live in @principles/host-runtime.
  'product-telemetry/daily-identity.ts',
  'product-telemetry/snapshot-contract.ts',
  // PRI-372 (T-G)
  'diagnostician/diag-rootcause-output.ts',
  'diagnostician/diag-distiller-output.ts',
  'diagnostician/rootcause-prompt-builder.ts',
  'diagnostician/distiller-prompt-builder.ts',
  'diagnostician/router-prompt-builder.ts',
  'internalization/diag-rootcause-runner.ts',
  'internalization/diag-distiller-runner.ts',
  'internalization/diag-router-runner.ts',
  // PRI-419: L2 agent loop adapter (core, pure orchestration of pi-agent-core; no node:* imports)
  'adapter/l2-agent-loop-adapter.ts',
  // PRI-419: L2 agent loop tool contract + typebox output redeclaration (pure logic, no I/O)
  'tools/agent-tool-contract.ts',
  'tools/dreamer-output-typebox.ts',
  // PRI-439: Artificer L2 agent loop tool contract + typebox output redeclaration (pure logic, no I/O)
  'tools/artificer-l2-tool-contract.ts',
  'tools/artificer-output-typebox.ts',
  // PRI-408: Production gate deps factory — canonical vm-based rule compilation
  'activation/production-gate-deps.ts',
  // PRI-408: Formal approval-completion production service
  'activation/approval-completion-service.ts',
  // PRI-431: L2 principle reader (pure logic, extracted from pd-cli + plugin duplicates)
  'build-l2-principle-reader.ts',
  // PRI-446: pure logic migrated from openclaw-plugin into core
  'evidence-triage/observation-resolver.ts',
  'detection/detection-funnel-policy.ts',
  'detection/index.ts',
  // PRI-470: IntentDecisionRecord durable store + types (SPEC §21.7)
  'intent/intent-decision-record.ts',
  'store/intent/sqlite-intent-decision-store.ts',
  'store/intent/index.ts',
] as const;
const REQUIRED_TEST_FILES = [
  'pain-to-principle-service.test.ts',
  'pain-chain-read-model.test.ts',
  'pruning-read-model.test.ts',
  // PRI-28
  'operator-health-read-model.test.ts',
  'candidate-audit.test.ts',
  // PRI-56 (lifecycle-read-model.test.ts is at internalization/lifecycle-read-model.test.ts, not in __tests__/)
  // Skipping — test file lives at ../internalization/ not __tests__/internalization/
  // PRI-62
  'internalization-state-machine.test.ts',
  // PRI-65
  'pitask-metadata.test.ts',
  // PRI-67
  'dreamer-runner.test.ts',
  // PRI-109
  'scribe-runner-vslice.test.ts',
  // PRI-111
  'artificer-runner-vslice.test.ts',
  // PRI-EVAL
  'evaluator-runner-vslice.test.ts',
  // PRI-RR
  'rollout-reviewer-runner-vslice.test.ts',
  // PRI-74 (follow-up to PRI-75 Phase 3)
  '../../prompt-builder/__tests__/routing-guidance.test.ts',
  // PRI-81 Phase B
  '../../prompt-builder/__tests__/focus-compression.test.ts',
  // PRI-76 test file deleted in GFI-COMPLETE-REMOVAL-001.
  // PRI-115
  'golden-trace-replay-validator.test.ts',
  // PRI-140
  '../store/sqlite-connection-pragma.test.ts',
  // PRI-141
  'task-three-strikes.test.ts',
  // PRI-139
  'l1-hard-cap.test.ts',
  // PRI-142
  'intake-to-internalization-bridge.test.ts',
  // PRI-144
  '../activation/__tests__/activation-dispatcher.test.ts',
  // PRI-145
  '../activation/__tests__/approval-queue.test.ts',
  '../activation/__tests__/sqlite-approval-store.test.ts',
  // PRI-190
  'full-trace-contract.test.ts',
  // PRI-191/192/193 test files removed with their modules (PRI-770)
  // PRI-173
  '../internalization/__tests__/refiner-rulehost-gate.test.ts',
  // PRI-146
  '../activation/writers/__tests__/rule-host-writer.test.ts',
  // PRI-215
  'synthetic-baseline.test.ts',
  // PRI-239
  '../feature-flags/__tests__/feature-flag-contract.test.ts',
  // PRI-295
  '../activation/__tests__/prompt-activation-reader-contract.test.ts',
  // PRI-372 (T-G)
  '../diagnostician/__tests__/diag-rootcause-output.test.ts',
  '../diagnostician/__tests__/diag-distiller-output.test.ts',
  '../diagnostician/__tests__/rootcause-prompt-builder.test.ts',
  '../diagnostician/__tests__/distiller-prompt-builder.test.ts',
  '../diagnostician/__tests__/router-prompt-builder.test.ts',
  '../internalization/__tests__/diag-rootcause-runner.test.ts',
  '../internalization/__tests__/diag-distiller-runner.test.ts',
  '../internalization/__tests__/diag-router-runner.test.ts',
  '../internalization/__tests__/diag-chain-e2e.test.ts',
  // PRI-431
  'build-l2-principle-reader.test.ts',
  // PRI-469
  'evidence-chain-intent-tension.test.ts',
  // PRI-470: IntentDecisionRecord types + SQLite store
  '../intent/__tests__/intent-decision-record.test.ts',
  '../store/intent/__tests__/sqlite-intent-decision-store.test.ts',
];

const REQUIRED_DOC_FILES: string[] = [];

// Historical layout manifest — ONE assertion per category instead of one `it()`
// per file (this block used to expand to ~120 near-identical cases that could
// only ever fail for the same reason: "someone moved/removed a file").
//
// The invariant is unchanged — every listed file must still exist — but a
// failure now names the WHOLE missing set in one line instead of failing N
// separate tests, and the suite no longer pays N test-scheduling costs for a
// single `existsSync`. Keep the manifest as the baseline: it is the only thing
// that notices a module silently deleted without its tests moving with it.
describe('historical layout manifest', () => {
  it('every listed runtime source file is present', async () => {
    const { existsSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const missing = REQUIRED_SOURCE_FILES.filter((file) => !existsSync(resolve(__dirname, '..', file)));
    expect(missing).toEqual([]);
  });

  it('every listed test file is present', async () => {
    const { existsSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const missing = REQUIRED_TEST_FILES.filter((file) => !existsSync(resolve(__dirname, file)));
    expect(missing).toEqual([]);
  });

  it('every listed doc file is present', async () => {
    const { existsSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const missing = REQUIRED_DOC_FILES.filter((file) => !existsSync(resolve(__dirname, file)));
    expect(missing).toEqual([]);
  });
});

// ── Public API exports ─────────────────────────────────────────────────────

describe('runtime public API (index.ts barrel)', () => {
  const barrel = import('../index.js');

  const REQUIRED_EXPORTS = [
    // PRI-12
    'PainToPrincipleService',
    // PRI-14
    'PainChainReadModel',
    // M8
    'PainSignalBridge',
    'createPainSignalBridge',
    'recordPainSignalObservability',
    // PRI-15
    'PruningReadModel',
    // PRI-13 → factory
    'resolveRuntimeConfigFromPdConfig',
    'validateRuntimeConfig',
    // PRI-28
    'OperatorHealthReadModel',
    'auditCandidateLedgerConsistency',
    // PRI-43
    'decideInternalizationRoute',
    // PRI-44
    'generateFromTemplate',
    'checkForbiddenPatterns',
    'checkReturnStatementsMissingFields',
    // PRI-45
    'mergeDecisions',
    // PRI-149 Tier 2
    'createRecoverySweepService',
    // PRI-239
    'validateFeatureFlagRaw',
    'computeEffectiveFlags',
    // PRI-295
    'filterPromptActivations',
    'resolvePrincipleFromArtifact',
    'trimToBudget',
    'renderPrinciplesToDirectives',
    // PRI-431
    'buildL2PrincipleReaderFromLedger',
    // LLM output hardening — shared utility
    'stripFabricatedCorePrincipleIds',
    // PRI-470: IntentDecisionRecord durable SQLite store
    'SqliteIntentDecisionStore',
    // Slice 1 (PRI-543): fingerprint for feedback dedup/clustering
    'computeFeedbackFingerprint',
  ];

  for (const name of REQUIRED_EXPORTS) {
    it(`exports ${name}`, async () => {
      const mod = (await barrel) as Record<string, unknown>;
      expect(mod).toHaveProperty(name);
      expect(typeof mod[name]).toBe('function');
    }, 15_000);
  }

  // PRI-171: TypeBox schema exports (objects, not functions)
  const REQUIRED_SCHEMA_EXPORTS = [
    'FullTracePayloadSchema',
    'ToolCallEntrySchema',
    'PainContextSchema',
    // PRI-190
    'FullTracePayloadV2Schema',
    'TraceSourceRefSchema',
    'TraceTimelineEntrySchema',
    'TraceEventKindSchema',
    'SourceRefKindSchema',
  ];

  for (const name of REQUIRED_SCHEMA_EXPORTS) {
    it(`exports schema ${name}`, async () => {
      const mod = (await barrel) as Record<string, unknown>;
      expect(mod).toHaveProperty(name);
      expect(typeof mod[name]).toBe('object');
    }, 15_000);
  }
});

describe('PRI-42 internalization boundary', () => {
  it('core internalization has zero openclaw-plugin imports', async () => {
    const { existsSync, readdirSync, readFileSync } = await import('node:fs');
    const { resolve, join } = await import('node:path');
    const intDir = resolve(__dirname, '..', 'internalization');
    expect(existsSync(intDir)).toBe(true);

    const files = readdirSync(intDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    for (const file of files) {
      const src = readFileSync(join(intDir, file), 'utf-8');
      expect(src).not.toContain('openclaw-plugin');
      expect(src).not.toContain('../../../openclaw-plugin');
    }
  });

  it('PEAT-B1: evidence-triage has zero openclaw-plugin imports', async () => {
    const { existsSync, readdirSync, readFileSync } = await import('node:fs');
    const { resolve, join } = await import('node:path');
    const triageDir = resolve(__dirname, '..', 'evidence-triage');
    expect(existsSync(triageDir)).toBe(true);

    const files = readdirSync(triageDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    for (const file of files) {
      const src = readFileSync(join(triageDir, file), 'utf-8');
      expect(src).not.toContain('openclaw-plugin');
      expect(src).not.toContain('../../../openclaw-plugin');
    }
  });

  it('PRI-446: detection has zero openclaw-plugin imports', async () => {
    const { existsSync, readdirSync, readFileSync } = await import('node:fs');
    const { resolve, join } = await import('node:path');
    const dir = resolve(__dirname, '..', 'detection');
    expect(existsSync(dir)).toBe(true);

    const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    for (const file of files) {
      const src = readFileSync(join(dir, file), 'utf-8');
      expect(src).not.toContain('openclaw-plugin');
      expect(src).not.toContain('../../../openclaw-plugin');
    }
  });
});

// ── PRI-44: Principle-compiler core boundary ──────────────────────────────────

describe('PRI-44 principle-compiler core boundary', () => {
  it('core template-generator.ts has zero infrastructure imports', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'internalization', 'template-generator.ts'), 'utf-8');
    expect(src).not.toContain('node:vm');
    expect(src).not.toContain('node:fs');
    expect(src).not.toContain('openclaw-plugin');
  });

  it('core rule-code-validator.ts has zero infrastructure imports', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'internalization', 'rule-code-validator.ts'), 'utf-8');
    expect(src).not.toContain('node:vm');
    expect(src).not.toContain('node:fs');
    expect(src).not.toContain('openclaw-plugin');
  });
});

// ── PRI-45: RuleHost adapter boundary ────────────────────────────────────────

describe('PRI-45 RuleHost adapter boundary', () => {
  it('core rule-host-evaluator.ts has zero infrastructure imports', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'internalization', 'rule-host-evaluator.ts'), 'utf-8');
    expect(src).not.toContain('node:vm');
    expect(src).not.toContain('node:fs');
    expect(src).not.toContain('openclaw-plugin');
  });

  it('core rule-host-adapter.ts has zero infrastructure imports', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'internalization', 'rule-host-adapter.ts'), 'utf-8');
    expect(src).not.toContain('node:vm');
    expect(src).not.toContain('node:fs');
    expect(src).not.toContain('openclaw-plugin');
  });

});

describe('PRI-198 RuntimeStateHandle lifecycle facade', () => {
  it('barrel exports createRuntimeStateHandle and RuntimeStateHandle', async () => {
    const mod = (await import('../index.js')) as Record<string, unknown>;
    expect(mod).toHaveProperty('createRuntimeStateHandle');
  });
});

describe('PRI-47 store modularization Phase 2', () => {
  it('barrel still exports all store symbols', async () => {
    const mod = (await import('../index.js')) as Record<string, unknown>;
    const storeSymbols = [
      'SqliteTaskStore', 'SqliteRunStore', 'SqliteConnection',
      'SqliteTrajectoryLocator', 'SqliteHistoryQuery', 'SqliteContextAssembler',
      'SqliteDiagnosticianCommitter',
      'ResilientContextAssembler', 'ResilientHistoryQuery',
      'DefaultLeaseManager', 'DefaultRetryPolicy', 'DefaultRecoverySweep',
      'StoreEventEmitter', 'storeEmitter',
      'RuntimeStateManager',
      'DEFAULT_HISTORY_PAGE_SIZE', 'MAX_HISTORY_PAGE_SIZE', 'DEFAULT_TIME_WINDOW_MS',
    ];
    for (const sym of storeSymbols) {
      expect(mod).toHaveProperty(sym);
    }
  });

  it('barrel exports Memory*Store test doubles', async () => {
    const mod = (await import('../index.js')) as Record<string, unknown>;
    const memoryStores = [
      'MemoryTaskStore', 'MemoryRunStore', 'MemoryCommitStore',
      'MemoryCandidateStore', 'MemoryArtifactStore',
    ];
    for (const sym of memoryStores) {
      expect(mod).toHaveProperty(sym);
    }
  });
});

describe('PRI-61 Internalization Peer Runner Contracts', () => {
  it('PEER_NO_DIRECT_CHAINING: job graph defines edge validation only, no execution', async () => {
    const { validateEdge, ALLOWED_EDGES } = await import('../internalization/internalization-job-graph.js');
    // validateEdge is a pure function — no side effects, no execution
    expect(typeof validateEdge).toBe('function');
    expect(Array.isArray(ALLOWED_EDGES)).toBe(true);
    // Edge validation is read-only — no task creation or state mutation
    const result = validateEdge('dreamer', 'philosopher');
    expect(typeof result).toBe('boolean');
  });
});

describe('PRI-62 Internalization State Machine Guards', () => {
  it('PEER_NO_DIRECT_CHAINING: state machine returns proposals, not execute calls', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    // Pure function — returns an object, no side effects
    const { createMinimalPITaskRecord } = await import('../internalization/peer-runner-contracts.js');
    const task = createMinimalPITaskRecord('t1', 'dreamer', 'prompt');
    task.status = 'succeeded';
    task.outputArtifactRefs = [];
    const result = createNextTaskProposal(task, []);
    expect(result === null || typeof result === 'object').toBe(true);
  });
});

describe('PRI-87 DefaultDreamerValidator strict validation', () => {
  it('PRODUCTION_USES_STRICT_VALIDATOR: run-once delegates to the shared executor, which pins DefaultDreamerValidator (PRI-1293 Phase 2B moved construction out of run-once)', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const runOnceSrc = readFileSync(resolve(
      __dirname, '..', '..', '..', '..', 'pd-cli', 'src', 'commands', 'runtime-internalization-run-once.ts'
    ), 'utf-8');
    // run-once no longer constructs runners at all — the executor owns that.
    expect(runOnceSrc).toContain('executeSelectedInternalizationTask');
    expect(runOnceSrc).not.toContain('new DreamerRunner(');
    expect(runOnceSrc).not.toContain('new PassThroughDreamerValidator()');
    // The strict validator is pinned once, inside the ONE shared executor.
    // PRI-1301: the executor is its own module now (pure move out of the
    // consumer cycle) — the pin reads the canonical construction module.
    const executorSrc = readFileSync(resolve(
      __dirname, '..', '..', '..', '..', 'host-runtime', 'src', 'internalization-task-executor.ts'
    ), 'utf-8');
    expect(executorSrc).toContain('new DefaultDreamerValidator()');
    expect(executorSrc).not.toContain('PassThroughDreamerValidator');
  });
});

describe('PRI-111 ArtificerRunner boundary', () => {
  it('SCHEMA_REGISTRY: shared output-schema-registry registers unified artificer-rule-output schema', async () => {
    // PRI-1139: runtime has() assertion instead of source-text matching —
    // the source still contains the versioned spelling inside the alias
    // table, so a text scan can no longer distinguish canonical keys from
    // compat aliases (plan §12 item 2).
    const { OUTPUT_SCHEMA_REGISTRY, resolveOutputSchema } = await import('../adapter/output-schema-registry.js');
    expect(OUTPUT_SCHEMA_REGISTRY.has('artificer-rule-output')).toBe(true);
    expect(OUTPUT_SCHEMA_REGISTRY.has('artificer-rule-output-v1')).toBe(false);
    // The pre-cutover v2 spelling stays readable through the alias table.
    expect(resolveOutputSchema('artificer-rule-output-v2')).toBe(OUTPUT_SCHEMA_REGISTRY.get('artificer-rule-output'));
  });
});

describe('PRI-EVAL EvaluatorRunner boundary', () => {
  it('SCHEMA_REGISTRY: shared output-schema-registry registers evaluator-output schema', async () => {
    // PRI-1139: runtime has() assertion (plan §12 item 2) — see the
    // artificer twin above for the rationale.
    const { OUTPUT_SCHEMA_REGISTRY, resolveOutputSchema } = await import('../adapter/output-schema-registry.js');
    expect(OUTPUT_SCHEMA_REGISTRY.has('evaluator-output')).toBe(true);
    expect(resolveOutputSchema('evaluator-output-v1')).toBe(OUTPUT_SCHEMA_REGISTRY.get('evaluator-output'));
  });
});

describe('PRI-RR RolloutReviewerRunner boundary', () => {
  it('SCHEMA_REGISTRY: shared output-schema-registry registers rollout-reviewer-output schema', async () => {
    // PRI-1139: runtime has() assertion (plan §12 item 2) — see the
    // artificer twin above for the rationale.
    const { OUTPUT_SCHEMA_REGISTRY, resolveOutputSchema } = await import('../adapter/output-schema-registry.js');
    expect(OUTPUT_SCHEMA_REGISTRY.has('rollout-reviewer-output')).toBe(true);
    expect(resolveOutputSchema('rollout-reviewer-output-v1')).toBe(OUTPUT_SCHEMA_REGISTRY.get('rollout-reviewer-output'));
  });
});

describe('PRI-114: correction-proposal boundary', () => {
  it('CORE_PURE: correction-proposal.ts has zero infrastructure imports', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'internalization', 'correction-proposal.ts'), 'utf-8');
    expect(src).not.toContain('node:vm');
    expect(src).not.toContain('node:fs');
    expect(src).not.toContain('openclaw-plugin');
    expect(src).not.toContain('require(');
  });
});

// ── PRI-172: Refiner Sandbox Wrapper boundary ────────────────────────────

describe('PRI-172: refiner-sandbox-wrapper boundary', () => {
  it('CORE_PURE: refiner-sandbox-wrapper.ts has zero infrastructure imports', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'internalization', 'refiner-sandbox-wrapper.ts'), 'utf-8');
    const importLines = src.split('\n').filter((line) => line.trim().startsWith('import'));
    const vmImports = importLines.filter((line) => line.includes('node:vm'));
    expect(vmImports).toEqual([]);
    const fsImports = importLines.filter((line) => line.includes('node:fs'));
    expect(fsImports).toEqual([]);
    expect(src).not.toContain('openclaw-plugin');
    expect(src).not.toContain('eval(');
    expect(src).not.toContain('new Function');
  });

  it('REUSES_FORBIDDEN: refiner-sandbox-wrapper.ts imports checkForbiddenPatterns from rule-code-validator', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'internalization', 'refiner-sandbox-wrapper.ts'), 'utf-8');
    expect(src).toContain("from './rule-code-validator.js'");
    expect(src).toContain('checkForbiddenPatterns');
  });
});

// ── PRI-173: Refiner RuleHost Gate boundary ────────────────────────────

describe('PRI-173: refiner-rulehost-gate boundary', () => {
  it('CORE_PURE: refiner-rulehost-gate.ts has zero infrastructure imports', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'internalization', 'refiner-rulehost-gate.ts'), 'utf-8');
    expect(src).not.toContain('node:vm');
    expect(src).not.toContain('node:fs');
    expect(src).not.toContain('node:path');
    expect(src).not.toContain('node:process');
    expect(src).not.toContain('openclaw-plugin');
    expect(src).not.toContain('eval(');
    expect(src).not.toContain('new Function');
  });
});

describe('PRI-146: RuleHostWriter shadow activation boundary', () => {
  it('CORE_PURE: rule-host-writer.ts has zero infrastructure imports', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'activation', 'writers', 'rule-host-writer.ts'), 'utf-8');
    expect(src).not.toContain('node:vm');
    expect(src).not.toContain('node:fs');
    expect(src).not.toContain('node:path');
    expect(src).not.toContain('node:process');
    expect(src).not.toContain('openclaw-plugin');
    expect(src).not.toContain('eval(');
    expect(src).not.toContain('new Function');
  });

  it('SHADOW_AFTER_APPROVAL: rule-host-writer.ts uses shadow action for owner-approved activations (PRI-489)', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'activation', 'writers', 'rule-host-writer.ts'), 'utf-8');
    // PRI-489: Owner approval creates a SHADOW activation first. The only
    // shadow -> live transition is `pd activation promote` (atomic action
    // rewrite in SqliteActivationStateStore.promoteActivation). Live action
    // must never appear as a return value from activate(), only in comments
    // documenting the promote path.
    expect(src).toContain("action: 'code_tool_hook_shadow_activate'");
    expect(src).toContain('accepted_shadow');
  });

  it('USES_GATE: rule-host-writer.ts imports evaluateRefinerRuleHostGate', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'activation', 'writers', 'rule-host-writer.ts'), 'utf-8');
    expect(src).toContain('evaluateRefinerRuleHostGate');
    expect(src).toContain("from '../../internalization/refiner-rulehost-gate.js'");
  });

  it('IMPLEMENTS_CHANNEL_WRITER: rule-host-writer.ts implements ChannelWriter interface', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'activation', 'writers', 'rule-host-writer.ts'), 'utf-8');
    expect(src).toContain('implements ChannelWriter');
    expect(src).toContain("channel = 'code_tool_hook'");
  });

  it('BARREL_EXPORTS: activation/index.ts exports RuleHostWriter', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'activation', 'index.ts'), 'utf-8');
    expect(src).toContain('RuleHostWriter');
    expect(src).toContain("from './writers/rule-host-writer.js'");
  });

  it('CHANNEL_MAP: code_tool_hook is in HIGH_RISK_CHANNEL_MAP', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'activation', 'activation-types.ts'), 'utf-8');
    expect(src).toContain("code_tool_hook: 'high'");
  });
});
// ── PRI-215: Synthetic baseline architecture boundary ──────────────────────
//
// After PRI-206, the architecture is:
//   Core: packages/principles-core/src/runtime/synthetic-baseline.ts
//     (pure contract/helper code — zero I/O)
//   I/O Runner: packages/pd-cli/src/services/synthetic-baseline-runner.ts
//   CLI Command: packages/pd-cli/src/commands/runtime-synthetic-baseline.ts
//
// These guards prevent future PRs from moving I/O back into core.
// ERR-011 reference: core must not import runtime orchestration classes
// ERR-012 reference: guard against stale-main rollback of baseline
// ERR-002 reference: not applicable — no degrade path in these tests

const FORBIDDEN_NODE_IO_MODULES = new Set([
  'fs',
  'fs/promises',
  'path',
  'os',
  'child_process',
  'process',
  'better-sqlite3',
  'node:fs',
  'node:path',
  'node:os',
  'node:child_process',
  'node:process',
]);

const FORBIDDEN_RUNTIME_ORCHESTRATION_CLASSES = new Set([
  'RuntimeStateManager',
  'SqliteContextAssembler',
  'SqliteHistoryQuery',
  'SqliteDiagnosticianCommitter',
  'PainSignalBridge',
  'SplitDiagnosticianRunner',
  'DisabledDiagnosticianRunner',
  'DiagRootCauseRunner',
  'DiagDistillerRunner',
  'DiagRouterRunner',
  'TestDoubleRuntimeAdapter',
  'OperatorHealthReadModel',
  'createInternalizationQueueReadModel',
  'PrincipleTreeLedgerAdapter',
  'CandidateIntakeService',
]);

describe('PRI-215 synthetic baseline architecture boundary', () => {
  function extractImportModulePaths(src: string): string[] {
    const paths: string[] = [];
    for (const m of src.matchAll(/import\s+[\s\S]*?from\s+['"]([^'"]+)['"]/g)) {
      if (m[1] != null) paths.push(m[1]);
    }
    for (const m of src.matchAll(/import\s+['"]([^'"]+)['"]/g)) {
      if (m[1] != null && !paths.includes(m[1])) paths.push(m[1]);
    }
    return paths;
  }

  function extractImportIdentifiers(src: string): string[] {
    const ids: string[] = [];
    for (const block of src.matchAll(/import\s+([\s\S]*?)\s+from\s+['"][^'"]+['"]/g)) {
      if (block[1] == null) continue;
      const clause = block[1].trim();
      const defaultMatch = /^(\w+)/.exec(clause);
      if (defaultMatch?.[1]) ids.push(defaultMatch[1]);
      const namedMatch = /\{([\s\S]*)\}/.exec(clause);
      if (namedMatch?.[1]) {
        namedMatch[1].split(',').forEach((part) => {
          const trimmed = part.trim();
          if (!trimmed) return;
          const asParts = trimmed.split(/\s+as\s+/);
          if (asParts[0]) ids.push(asParts[0].trim());
          if (asParts.length > 1) {
            const alias = asParts[asParts.length - 1];
            if (alias) ids.push(alias.trim());
          }
        });
      }
    }
    return ids;
  }

  // ── Core boundary: no Node I/O imports ──────────────────────────────────
  it('CORE_NO_NODE_IO: synthetic-baseline.ts does not import Node I/O modules', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'synthetic-baseline.ts'), 'utf-8');
    const importModulePaths = extractImportModulePaths(src);
    for (const mod of FORBIDDEN_NODE_IO_MODULES) {
      const found = importModulePaths.filter((p) => p === mod || p.startsWith(mod + '/'));
      expect(found).toEqual([]);
    }
  });

  // ── Core boundary: no runtime orchestration imports ─────────────────────
  it('CORE_NO_RUNTIME_CLASSES: synthetic-baseline.ts does not import runtime orchestration classes', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'synthetic-baseline.ts'), 'utf-8');
    const importIdentifiers = extractImportIdentifiers(src);
    for (const cls of FORBIDDEN_RUNTIME_ORCHESTRATION_CLASSES) {
      expect(importIdentifiers).not.toContain(cls);
    }
  });

  // ── Import parsing: side-effect import detection ────────────────────────
  it('IMPORT_PARSING_SIDE_EFFECT: extractImportModulePaths catches side-effect imports like import "node:fs"', () => {
    const src = `import 'node:fs';\nimport { foo } from 'bar';\n`;
    const paths = extractImportModulePaths(src);
    expect(paths).toContain('node:fs');
    expect(paths).toContain('bar');
  });

  // ── Import parsing: multiline import detection ──────────────────────────
  it('IMPORT_PARSING_MULTILINE: extractImportModulePaths catches multiline imports from forbidden modules', () => {
    const src = `import {\n  RuntimeStateManager,\n  SqliteContextAssembler\n} from './runtime';\n`;
    const paths = extractImportModulePaths(src);
    expect(paths).toContain('./runtime');
  });

  // ── Import parsing: aliased named import detection ──────────────────────
  it('IMPORT_PARSING_ALIAS: extractImportIdentifiers catches both original and alias for "as" imports', () => {
    const src = `import { RuntimeStateManager as RSM, PainSignalBridge } from './runtime';\n`;
    const ids = extractImportIdentifiers(src);
    expect(ids).toContain('RuntimeStateManager');
    expect(ids).toContain('RSM');
    expect(ids).toContain('PainSignalBridge');
  });

  it('FROZEN_LEGACY_UNTOUCHED: ADR-0005 frozen files are not imported by synthetic-baseline.ts', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'synthetic-baseline.ts'), 'utf-8');
    expect(src).not.toContain('nocturnal-trinity');
    expect(src).not.toContain('nocturnal-arbiter');
    expect(src).not.toContain('nocturnal-service');
  });
});

describe('PRI-225: No unsafe type assertions on untrusted metadata arrays', () => {
  it('INTEGRITY_READ_MODEL_NO_AS_STRING_ARRAY: internalization-chain-integrity-read-model.ts must not use `as string[]` on untrusted data', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'internalization-chain-integrity-read-model.ts'), 'utf-8');
    expect(src).not.toContain('as string[]');
  });
});

describe('PRI-239: Feature flag registry architecture boundary', () => {
  it('CORE_NO_NODE_IO: feature-flag-contract.ts does not import Node I/O modules', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'feature-flags', 'feature-flag-contract.ts'), 'utf-8');
    expect(src).not.toMatch(/from\s+['"]node:fs['"]/);
    expect(src).not.toMatch(/from\s+['"]node:path['"]/);
    expect(src).not.toMatch(/from\s+['"]fs['"]/);
    expect(src).not.toMatch(/from\s+['"]path['"]/);
    expect(src).not.toMatch(/from\s+['"]js-yaml['"]/);
  });

  it('CORE_NO_RUNTIME_CLASSES: feature-flag-contract.ts does not import runtime orchestration classes', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'feature-flags', 'feature-flag-contract.ts'), 'utf-8');
    expect(src).not.toContain('RuntimeStateManager');
    expect(src).not.toContain('InternalizationOrchestrator');
    expect(src).not.toContain('SqliteConnection');
  });
});

describe('PRI-304: PD-Owned Config Contract barrel exports and purity', () => {
  it('CORE_PURE: config/ module has zero infrastructure imports', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const configDir = resolve(__dirname, '..', 'config');
    const files = ['pd-config-types.ts', 'pd-config-validate.ts', 'pd-config-defaults.ts', 'pd-config-effective.ts', 'pd-config-redaction.ts', 'pd-config-feature-flags.ts', 'index.ts'];
    for (const file of files) {
      const src = readFileSync(resolve(configDir, file), 'utf-8');
      expect(src).not.toContain('node:fs');
      expect(src).not.toContain('node:path');
      expect(src).not.toContain('node:process');
      expect(src).not.toContain('openclaw-plugin');
      expect(src).not.toContain('eval(');
      expect(src).not.toContain('new Function');
    }
  });
});

describe('PRI-372: split diagnostician runners extend BasePeerRunner', () => {
  it('DiagRootCauseRunner extends BasePeerRunner', async () => {
    const { DiagRootCauseRunner } = await import('../internalization/diag-rootcause-runner.js');
    const { BasePeerRunner } = await import('../runner/base-peer-runner.js');
    expect(DiagRootCauseRunner.prototype).toBeInstanceOf(BasePeerRunner);
  });

  it('DiagDistillerRunner extends BasePeerRunner', async () => {
    const { DiagDistillerRunner } = await import('../internalization/diag-distiller-runner.js');
    const { BasePeerRunner } = await import('../runner/base-peer-runner.js');
    expect(DiagDistillerRunner.prototype).toBeInstanceOf(BasePeerRunner);
  });

  it('DiagRouterRunner extends BasePeerRunner', async () => {
    const { DiagRouterRunner } = await import('../internalization/diag-router-runner.js');
    const { BasePeerRunner } = await import('../runner/base-peer-runner.js');
    expect(DiagRouterRunner.prototype).toBeInstanceOf(BasePeerRunner);
  });
});
// ── PRI-416: Type Single-Ownership Guards ──────────────────────────────────────
//
// These guards ensure that critical types/functions are defined exactly once
// within principles-core/src/. This prevents the "duplicate type definition"
// debt that led to PRI-413/PRI-415 (e.g., HybridLedgerStore in both
// principle-tree-ledger.ts and types.ts).

describe('PRI-416: type single-ownership guards', () => {
  let fs: typeof import('fs'); // eslint-disable-line @typescript-eslint/consistent-type-imports
  let pathModule: typeof import('path'); // eslint-disable-line @typescript-eslint/consistent-type-imports
  let coreSrcDir: string;

  beforeAll(async () => {
    fs = await import('fs');
    pathModule = await import('path');
    coreSrcDir = pathModule.resolve(__dirname, '..', '..');
  });

  function findDefinitions(pattern: RegExp): string[] {
    const hits: string[] = [];
    function scan(dir: string): void {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = pathModule.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
          scan(full);
        } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
          const content = fs.readFileSync(full, 'utf-8');
          if (pattern.test(content)) {
            hits.push(full.replace(coreSrcDir + pathModule.sep, '').replace(coreSrcDir + '/', '').replace(/\\/g, '/'));
          }
        }
      }
    }
    scan(coreSrcDir);
    return hits;
  }

  it('HybridLedgerStore is defined exactly once in core/src/', () => {
    const hits = findDefinitions(/export\s+interface\s+HybridLedgerStore\s*\{/);
    expect(hits).toEqual(['runtime/types/ledger-store.ts']);
  });

  it('atomicWriteFileSync is NOT exported from any core/src/ file (PRI-443 Phase 4)', () => {
    // After PRI-443 Phase 4, atomicWriteFileSync is inlined as a PRIVATE helper
    // inside principle-tree-ledger.ts. It must NOT be exported from core.
    const hits = findDefinitions(/export\s+function\s+atomicWriteFileSync\s*\(/);
    expect(hits).toEqual([]);
  });

  it('atomicWriteFileSync is defined exactly once as a private function in principle-tree-ledger.ts (PRI-443 Phase 4)', () => {
    // The function is now a private (non-exported) helper inlined in principle-tree-ledger.ts
    const hits = findDefinitions(/function\s+atomicWriteFileSync\s*\(/);
    expect(hits).toEqual(['principle-tree-ledger.ts']);
  });
});
// The I/O seam registry below protects the pure modules' imports. Export
// admission checks names, but not which module owns this type.
describe('PRI-443: LedgerTreeStore type direction', () => {
  it('runtime/index.ts barrel re-exports LedgerTreeStore type from pure types module, not from principle-tree-ledger', async () => {
    const src = fsSync.readFileSync(pathSync.resolve(__dirname, '..', 'index.ts'), 'utf-8');
    // The type must come from the pure types module (./types/ledger-store.js),
    // NOT from the I/O module (../principle-tree-ledger.js).
    expect(src).toMatch(/export\s+type\s+\{\s*LedgerTreeStore\s*\}\s*from\s*['"]\.\/types\/ledger-store\.js['"]/);
    expect(src).not.toMatch(/export\s+type\s+\{\s*LedgerTreeStore\s*\}\s*from\s*['"]\.\.\/principle-tree-ledger\.js['"]/);
  });
});
// ── PRI-450 / PRI-462: Core I/O seam registry guard ───────────────────────────
//
// The single source of truth for core I/O files is
// `packages/principles-core/io-seam-registry.json` (PRI-462). It groups every
// whitelisted file into a named seam with a description explaining WHY the I/O
// is allowed. Both this test and `eslint.config.js` derive their exemption
// lists from that registry — there is no second hand-maintained list.
//
// To add a new I/O file: add it to the appropriate seam in the registry JSON.
// Both the architecture-regression test and the ESLint exemption update
// automatically. This forces developers to explain "which seam does this
// belong to and why?" in their PR.

interface IoSeam {
  name: string;
  description: string;
  files: string[];
}

interface IoSeamRegistry {
  seams: IoSeam[];
}

describe('PRI-450 / PRI-462: core I/O seam registry guard', () => {
  // Registry lives at packages/principles-core/io-seam-registry.json
  // (3 levels up from __tests__: __tests__ → runtime → src → principles-core)
  const registryPath = pathSync.resolve(__dirname, '..', '..', '..', 'io-seam-registry.json');
  const registryRaw = fsSync.readFileSync(registryPath, 'utf-8');
  const registry: unknown = JSON.parse(registryRaw);

  // Runtime-validate the registry shape (Runtime Contract Rule 1+2: treat
  // parsed JSON as unknown, validate with typeof/Array.isArray before access).
  // `as` is used only for type narrowing AFTER runtime checks, not to bypass them.
  function isValidRegistry(v: unknown): v is IoSeamRegistry {
    if (typeof v !== 'object' || v === null || !Object.hasOwn(v, 'seams')) return false;
    const { seams } = v as { seams: unknown };
    if (!Array.isArray(seams)) return false;
    return seams.every((s) =>
      typeof s === 'object' && s !== null &&
      typeof (s as Record<string, unknown>).name === 'string' &&
      typeof (s as Record<string, unknown>).description === 'string' &&
      Array.isArray((s as Record<string, unknown>).files) &&
      (s as { files: unknown[] }).files.every((f) => typeof f === 'string')
    );
  }

  // Flatten all registry files into a Set (relative to packages/principles-core/src/).
  const ALLOWED_IO_FILES: ReadonlySet<string> = new Set(
    isValidRegistry(registry)
      ? registry.seams.flatMap((s) => s.files)
      : []
  );

  // Extract all RUNTIME import module paths from source code.
  // Handles: import ... from 'mod', import 'mod' (side-effect), and multiline imports.
  // EXCLUDES `import type ... from` — type-only imports are erased at compile time
  // and do not introduce runtime I/O.
  //
  // The negative lookahead `(?!type\b)` after `import\s+` prevents matching
  // `import type { X } from 'mod'` and `import type X from 'mod'`.
  function extractImportPaths(src: string): string[] {
    const paths: string[] = [];
    // `import ... from 'mod'` — but NOT `import type ... from 'mod'`.
    for (const m of src.matchAll(/import\s+(?!type\b)[\s\S]*?from\s+['"]([^'"]+)['"]/g)) {
      if (m[1] != null) paths.push(m[1]);
    }
    // Side-effect `import 'mod'` — `import type 'mod'` is not valid TS so no
    // exclusion needed, but the lookahead keeps it defensive.
    for (const m of src.matchAll(/import\s+(?!type\b)['"]([^'"]+)['"]/g)) {
      if (m[1] != null && !paths.includes(m[1])) paths.push(m[1]);
    }
    return paths;
  }

  // Check if any runtime import path references a Node I/O module.
  // Covers fs, path, child_process, better-sqlite3 (including sub-paths like fs/promises).
  // Type-only imports (`import type ... from 'fs'`) are excluded by extractImportPaths.
  //
  // This MUST stay in sync with eslint.config.js `no-restricted-imports` patterns.
  // ESLint uses `allowTypeImports: true` for child_process/better-sqlite3, so the
  // arch test is the runtime-I/O backstop for those modules.
  function importsNodeIo(src: string): boolean {
    const paths = extractImportPaths(src);
    return paths.some((p) =>
      p === 'fs' || p.startsWith('fs/') ||
      p === 'node:fs' || p.startsWith('node:fs/') ||
      p === 'path' || p.startsWith('path/') ||
      p === 'node:path' || p.startsWith('node:path/') ||
      p === 'child_process' || p.startsWith('child_process/') ||
      p === 'node:child_process' || p.startsWith('node:child_process/') ||
      p === 'better-sqlite3'
    );
  }

  function collectTsFiles(dir: string, acc: string[]): void {
    const entries = fsSync.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = pathSync.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectTsFiles(fullPath, acc);
      } else if (
        entry.isFile() &&
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.test.ts') &&
        !entry.name.endsWith('.spec.ts')
      ) {
        acc.push(fullPath);
      }
    }
  }

  // ── Registry validity (PRI-462) ───────────────────────────────────────────

  it('io-seam-registry.json is valid: seams array with name/description/files', () => {
    expect(isValidRegistry(registry)).toBe(true);
    if (!isValidRegistry(registry)) return; // type narrowing
    expect(registry.seams.length).toBeGreaterThan(0);
    for (const seam of registry.seams) {
      expect(seam.name.length).toBeGreaterThan(0);
      expect(seam.description.length).toBeGreaterThan(0);
      expect(seam.files.length).toBeGreaterThan(0);
    }
  });

  it('registry has no duplicate files across seams', () => {
    if (!isValidRegistry(registry)) {
      // isValidRegistry test above will fail with details; skip here.
      expect(isValidRegistry(registry)).toBe(true);
      return;
    }
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const seam of registry.seams) {
      for (const f of seam.files) {
        if (seen.has(f)) dupes.push(f);
        seen.add(f);
      }
    }
    expect(dupes).toEqual([]);
  });

  it('every seam description explains why the I/O is allowed (non-trivial)', () => {
    if (!isValidRegistry(registry)) {
      expect(isValidRegistry(registry)).toBe(true);
      return;
    }
    const weak: string[] = [];
    for (const seam of registry.seams) {
      // Description must be at least 20 chars — a single word like "legacy" is
      // not an explanation. This forces maintainers to write a real rationale.
      if (seam.description.trim().length < 20) {
        weak.push(`${seam.name}: "${seam.description}"`);
      }
    }
    expect(weak).toEqual([]);
  });

  // ── Registry ↔ production files (PRI-450, EP-02) ──────────────────────────

  it('core/src/ production files: only registry-listed files import Node I/O modules (fs/path/child_process/better-sqlite3)', () => {
    const coreSrcDir = pathSync.resolve(__dirname, '..', '..');
    const allFiles: string[] = [];
    collectTsFiles(coreSrcDir, allFiles);

    const violations: string[] = [];
    for (const filePath of allFiles) {
      const content = fsSync.readFileSync(filePath, 'utf-8');
      if (importsNodeIo(content)) {
        const relPath = pathSync.relative(coreSrcDir, filePath).replace(/\\/g, '/');
        if (!ALLOWED_IO_FILES.has(relPath)) {
          violations.push(relPath);
        }
      }
    }

    if (violations.length > 0) {
      throw new Error(
        `Found ${violations.length} file(s) importing fs/path/child_process/better-sqlite3 that are NOT in io-seam-registry.json.\n` +
        `Add them to the appropriate seam in packages/principles-core/io-seam-registry.json.\n` +
        `Note: \`import type\` from these modules is allowed (erased at runtime) and won't trigger this.\n` +
        `Violations:\n  ` + violations.join('\n  ')
      );
    }
  });

  it('registry-listed files all exist on disk', () => {
    const coreSrcDir = pathSync.resolve(__dirname, '..', '..');
    const missing: string[] = [];
    for (const relPath of ALLOWED_IO_FILES) {
      const fullPath = pathSync.join(coreSrcDir, ...relPath.split('/'));
      if (!fsSync.existsSync(fullPath)) {
        missing.push(relPath);
      }
    }
    expect(missing).toEqual([]);
  });

  // ── Registry ↔ ESLint exemption (PRI-462, EP-06 single source of truth) ───
  //
  // ESLint's no-restricted-imports exemption list must be DERIVED from the
  // registry, not hand-maintained. This test verifies eslint.config.js
  // references the registry file, proving the two stay in sync.

  it('eslint.config.js derives fs/path exemption from the registry (no shadow list)', () => {
    const eslintPath = pathSync.resolve(__dirname, '..', '..', '..', '..', '..', 'eslint.config.js');
    const eslintSrc = fsSync.readFileSync(eslintPath, 'utf-8');
    // The eslint config must read the registry JSON — if this reference is
    // removed, someone has reintroduced a hand-maintained shadow list.
    expect(eslintSrc).toContain('io-seam-registry.json');
  });

  // ── Helper unit tests ─────────────────────────────────────────────────────

  it('importsNodeIo detects sub-path imports (fs/promises) and side-effect imports', () => {
    // Sub-path import
    expect(importsNodeIo(`import { mkdir } from 'node:fs/promises';`)).toBe(true);
    expect(importsNodeIo(`import { posix } from 'path/posix';`)).toBe(true);
    // Side-effect import
    expect(importsNodeIo(`import 'fs';`)).toBe(true);
    expect(importsNodeIo(`import "node:path";`)).toBe(true);
    // Standard import
    expect(importsNodeIo(`import * as fs from 'fs';`)).toBe(true);
    expect(importsNodeIo(`import { resolve } from 'node:path';`)).toBe(true);
    // Non-I/O imports
    expect(importsNodeIo(`import { foo } from 'bar';`)).toBe(false);
    expect(importsNodeIo(``)).toBe(false);
  });

  it('importsNodeIo detects child_process and better-sqlite3 runtime imports', () => {
    // Runtime child_process imports
    expect(importsNodeIo(`import { spawn } from 'child_process';`)).toBe(true);
    expect(importsNodeIo(`import { execSync } from 'node:child_process';`)).toBe(true);
    expect(importsNodeIo(`import { fork } from 'child_process/promises';`)).toBe(true);
    // Runtime better-sqlite3 import
    expect(importsNodeIo(`import Database from 'better-sqlite3';`)).toBe(true);
    // Mixed runtime + type import from child_process (still runtime I/O)
    expect(importsNodeIo(`import { spawn, type SpawnOptions } from 'child_process';`)).toBe(true);
  });

  it('importsNodeIo EXCLUDES `import type` (erased at runtime, no I/O)', () => {
    // Type-only imports from forbidden modules — must NOT trigger
    expect(importsNodeIo(`import type { Database } from 'better-sqlite3';`)).toBe(false);
    expect(importsNodeIo(`import type BetterSqlite3 from 'better-sqlite3';`)).toBe(false);
    expect(importsNodeIo(`import type { SpawnOptions } from 'child_process';`)).toBe(false);
    expect(importsNodeIo(`import type { Stats } from 'node:fs';`)).toBe(false);
    expect(importsNodeIo(`import type { Platform } from 'node:process';`)).toBe(false);
    // Mixed: a real `import type` next to a runtime import from a DIFFERENT module
    // — the type import is excluded, the runtime import is detected.
    expect(importsNodeIo(`import type { Database } from 'better-sqlite3';\nimport { spawn } from 'child_process';`)).toBe(true);
  });
});

// ===========================================================================
// SEC-BASE-1: Supply Chain Provenance Guards
// Guards the npm publish / CI supply chain controls declared in
// docs/architecture/SECURITY_BASELINE.md §3 (supply chain layer).
// ===========================================================================
describe('SEC-BASE-1: supply chain provenance guards', () => {
  const REPO_ROOT = pathSync.resolve(__dirname, '../../../../..');

  function readWorkflow(name: string): string | null {
    const p = pathSync.join(REPO_ROOT, '.github', 'workflows', name);
    try {
      return fsSync.readFileSync(p, 'utf8');
    } catch {
      return null;
    }
  }

  it('publish surface uses --provenance', () => {
    // Changesets cutover (SPEC v1.2): the per-package npm publish command
    // moved from publish-npm.yml into the shared action the train calls —
    // the invariant spans the whole publish surface.
    const workflow = readWorkflow('publish-npm.yml');
    expect(workflow, 'publish-npm.yml should exist').not.toBeNull();
    const actionPath = pathSync.join(REPO_ROOT, '.github', 'actions', 'publish-npm-package', 'action.yml');
    let action: string;
    try {
      action = fsSync.readFileSync(actionPath, 'utf8');
    } catch {
      action = '';
    }
    // G3.1/G3.1-A: the publish target is the VERIFIED candidate tarball, so an
    // explicit argument may sit between `publish` and `--provenance`. The
    // invariant is unchanged: the publish command carries --provenance.
    expect(`${workflow}\n${action}`).toMatch(/npm\s+publish\s+(?:\S+\s+)?--provenance/);
  });

  it('publish-npm.yml uses npm ci --ignore-scripts', () => {
    const content = readWorkflow('publish-npm.yml');
    expect(content).not.toBeNull();
    expect(content).toMatch(/npm\s+ci\s+--ignore-scripts/);
  });

  it('SECURITY.md exists at .github/SECURITY.md', () => {
    const p = pathSync.join(REPO_ROOT, '.github', 'SECURITY.md');
    expect(fsSync.existsSync(p), `${p} should exist`).toBe(true);
  });

  it('CodeQL workflow targets javascript-typescript', () => {
    const content = readWorkflow('codeql.yml');
    expect(content, 'codeql.yml should exist').not.toBeNull();
    expect(content).toMatch(/javascript-typescript/);
  });

  it('dependabot.yml covers npm and github-actions', () => {
    const p = pathSync.join(REPO_ROOT, '.github', 'dependabot.yml');
    const content = fsSync.readFileSync(p, 'utf8');
    expect(content).toMatch(/package-ecosystem:\s*['"]?npm['"]?/m);
    expect(content).toMatch(/package-ecosystem:\s*['"]?github-actions['"]?/m);
  });
});

// ===========================================================================
// SEC-BASE-2: Sandbox Escape Regression Guards
// Guards the vm sandbox layer declared in SECURITY_BASELINE.md §4.
// Escape payload regression lives in
// packages/openclaw-plugin/tests/core/sandbox-escape-regression.test.ts
// ===========================================================================
describe('SEC-BASE-2: sandbox escape regression guards', () => {
  const REPO_ROOT = pathSync.resolve(__dirname, '../../../../..');

  it('rule-code-validator forbids import.meta', async () => {
    const { checkForbiddenPatterns } = await import('../internalization/rule-code-validator.js');
    const labels = checkForbiddenPatterns('const u = import.meta.url;');
    expect(labels).toContain('import.meta');
  });

  it('rule-code-validator forbids WeakRef / FinalizationRegistry', async () => {
    const { checkForbiddenPatterns } = await import('../internalization/rule-code-validator.js');
    expect(checkForbiddenPatterns('new WeakRef({});')).toContain('WeakRef');
    expect(checkForbiddenPatterns('new FinalizationRegistry(() => {});')).toContain('FinalizationRegistry');
  });

  it('rule-code-validator forbids SharedArrayBuffer / Atomics', async () => {
    const { checkForbiddenPatterns } = await import('../internalization/rule-code-validator.js');
    expect(checkForbiddenPatterns('new SharedArrayBuffer(8);')).toContain('SharedArrayBuffer');
    expect(checkForbiddenPatterns('Atomics.load(new Int32Array(1), 0);')).toContain('Atomics');
  });

  it('rule-implementation-runtime.ts uses spawnSync with bounded resources', () => {
    const sourcePath = pathSync.join(REPO_ROOT, 'packages', 'openclaw-plugin', 'src', 'core', 'rule-implementation-runtime.ts');
    const source = fsSync.readFileSync(sourcePath, 'utf8');
    expect(source).toContain('spawnSync');
    expect(source).toContain('windowsHide: true');
    expect(source).toContain('maxBuffer');
    expect(source).toContain('--max-old-space-size');
    expect(source).toMatch(/timeout:\s*\w+/);
  });
});

// ===========================================================================
// SEC-BASE-3: PII Redaction Guards
// Guards the LIVE redaction chain: openclaw-plugin event-log delegates
// high-risk telemetry fields to the core redactTelemetryString authority,
// and the core redaction modules carry the production token/secret/path
// patterns. The message-sanitize hook delegation is pinned separately below.
//
// IMPLEMENTED (MVP): token/secret redaction (sk-, ghp_, lin_api_, bearer,
// Authorization header), absolute-path redaction, sensitive-key redaction
// POST-MVP GAPS (documented in SECURITY_BASELINE.md): <EMAIL>, <PHONE>,
// <CARD>, <IP>
// ===========================================================================
describe('SEC-BASE-3: PII redaction guards', () => {
  const REPO_ROOT = pathSync.resolve(__dirname, '../../../../..');

  it('openclaw-plugin event-log delegates high-risk telemetry fields to core redactTelemetryString', () => {
    const sourcePath = pathSync.join(REPO_ROOT, 'packages', 'openclaw-plugin', 'src', 'core', 'event-log.ts');
    const source = fsSync.readFileSync(sourcePath, 'utf8');
    // Delegate pattern: import from the core redaction authority + apply it.
    expect(source).toMatch(/import\s*\{[^}]*redactTelemetryString[^}]*\}\s*from\s*['"]@principles\/core\/runtime\/feedback\/redact-sensitive['"]/);
    expect(source).toMatch(/redactTelemetryString\s*\(/);
  });

  it('core live redaction modules carry token/secret and path redaction patterns', () => {
    const redactSensitive = fsSync.readFileSync(
      pathSync.join(REPO_ROOT, 'packages', 'principles-core', 'src', 'runtime', 'feedback', 'redact-sensitive.ts'), 'utf8');
    // token/secret patterns: OpenAI-style sk-, GitHub ghp_, Authorization header, REDACTED_VALUE replacement
    expect(redactSensitive).toContain('REDACTED_VALUE');
    expect(redactSensitive).toMatch(/sk-/);
    expect(redactSensitive).toMatch(/gh\[pousr\]|ghp_/);
    expect(redactSensitive).toMatch(/Authorization/);
    // absolute-path redaction for both Windows and POSIX paths
    expect(redactSensitive).toContain('<redacted-path>');

    const evidenceSanitizer = fsSync.readFileSync(
      pathSync.join(REPO_ROOT, 'packages', 'principles-core', 'src', 'runtime', 'evidence-sanitizer.ts'), 'utf8');
    // token-like patterns redacted on all strings + sensitive-key redaction
    expect(evidenceSanitizer).toContain('TOKEN_LIKE_PATTERNS');
    expect(evidenceSanitizer).toMatch(/sk-/);
    expect(evidenceSanitizer).toMatch(/ghp_/);
    expect(evidenceSanitizer).toMatch(/'authorization'/);
    expect(evidenceSanitizer).toContain('<sensitive___REDACTED___field>');
  });

  it('openclaw-plugin message-sanitize hook applies sanitization', () => {
    const sourcePath = pathSync.join(REPO_ROOT, 'packages', 'openclaw-plugin', 'src', 'hooks', 'message-sanitize.ts');
    const source = fsSync.readFileSync(sourcePath, 'utf8');
    // Delegate pattern: import from core + apply to message content
    expect(source).toMatch(/coreSanitize|sanitizeValue|sanitiz/i);
  });
});

// ===========================================================================
// SEC-BASE-4: Log Secret Redaction & SQLite SQL Injection Guards
// Guards that:
//   (a) core does not emit raw secret-named fields in logger output
//   (b) core does not string-concatenate SQL (uses parameterized queries)
// ===========================================================================
describe('SEC-BASE-4: log secret redaction & SQL injection guards', () => {
  const REPO_ROOT = pathSync.resolve(__dirname, '../../../../..');

  it('core source does not log raw api_key / token / secret / password fields', () => {
    const coreDir = pathSync.join(REPO_ROOT, 'packages', 'principles-core', 'src');
    const files = fsSync.readdirSync(coreDir, { recursive: true, encoding: 'utf8' })
      .filter((f): f is string => typeof f === 'string' && f.endsWith('.ts') && !f.includes('__tests__'));
    const suspicious: string[] = [];
    for (const f of files) {
      const content = fsSync.readFileSync(pathSync.join(coreDir, f), 'utf8');
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        if (/log(ger)?\./i.test(line) || /console\./.test(line)) {
          if (/\b(api[_-]?key|token|secret|password|credential)\b/i.test(line) && !/<REDACTED>/.test(line) && !/sanitiz/i.test(line)) {
            suspicious.push(`${f}:${idx + 1}: ${line.trim()}`);
          }
        }
      });
    }
    expect(suspicious, `Suspicious unredacted logger lines in core:\n${suspicious.join('\n')}`).toEqual([]);
  });

  it('core source does not string-concatenate SQL statements', () => {
    const coreDir = pathSync.join(REPO_ROOT, 'packages', 'principles-core', 'src');
    const files = fsSync.readdirSync(coreDir, { recursive: true, encoding: 'utf8' })
      .filter((f): f is string => typeof f === 'string'
        && f.endsWith('.ts')
        && !f.endsWith('.test.ts')
        && !f.includes('__tests__'));
    const suspicious: string[] = [];
    // Known-safe pre-built clause variables (constructed from controlled
    // conditions with `?` placeholders for values — not user input).
    // `placeholders` = e.g. `ids.map(() => '?').join(',')` → generates `?,?,?`
    //   (a string of `?` placeholder characters, NOT user values).
    const SAFE_CLAUSE_VARS = new Set([
      'whereClause', 'orderByClause', 'limitClause', 'setClause',
      'conflictClause', 'returningClause', 'onConflictClause',
      'placeholders',
      // Controlled compile-time column list used by the activation_decisions
      // table-rebuild migration (003) — column names are constants, values
      // are never interpolated.
      'ACTIVATION_DECISION_COLUMNS',
    ]);
    // DML statements that MUST use parameterized values (`?` placeholders).
    // DDL (ALTER TABLE / CREATE TABLE / CREATE INDEX / DROP) is excluded
    // because SQLite does not accept `?` placeholders for identifiers (column
    // names, table names) — DDL string-concat with controlled constants is
    // the only valid pattern and is verified separately.
    const DML_RE = /\b(SELECT|INSERT\s+INTO|UPDATE\s+\w|DELETE\s+FROM)\b/i;
    for (const f of files) {
      const content = fsSync.readFileSync(pathSync.join(coreDir, f), 'utf8');
      // Find line number offset for reporting.
      const lines = content.split('\n');
      // Match .prepare(`...`) and .exec(`...`) template-literal SQL arguments.
      // Uses [\s\S]*? (non-greedy, dotAll-equivalent) to capture multi-line
      // template literals. Only the FIRST argument (the SQL string) is inspected.
      const templateSqlRe = /\.(prepare|exec)\s*\(\s*`([\s\S]*?)`/g;
      let m: RegExpExecArray | null;
      while ((m = templateSqlRe.exec(content)) !== null) {
        // rc-2-no-as-bypass: RegExpExecArray indices are `string | undefined`
        // under noUncheckedIndexedAccess. Use array destructuring (ESLint
        // prefer-destructuring) + explicit undefined check (fail-loud).
        const [, , sqlBody] = m;
        if (sqlBody === undefined) continue;
        if (!DML_RE.test(sqlBody)) continue; // DDL-only is allowed
        // Find line number of the match start.
        const matchOffset = m.index;
        const lineNum = content.slice(0, matchOffset).split('\n').length;
        // Check for `${X}` interpolations inside the SQL template body.
        const interpRe = /\$\{([^}]+)\}/g;
        let im: RegExpExecArray | null;
        while ((im = interpRe.exec(sqlBody)) !== null) {
          const [, expr] = im;
          if (expr === undefined) continue;
          const exprTrimmed = expr.trim();
          // Safe: ends with .join(...) — column-list / placeholder-list pattern.
          if (/\.join\s*\(/.test(exprTrimmed)) continue;
          // Safe: known pre-built clause variable.
          const rootVar = exprTrimmed.split('.')[0]?.split('[')[0]?.split('(')[0];
          if (rootVar !== undefined && SAFE_CLAUSE_VARS.has(rootVar.trim())) continue;
          // Safe: numeric / length / index expressions (not user data).
          if (/^\d+$/.test(exprTrimmed) || /\.length$/.test(exprTrimmed)) continue;
          suspicious.push(`${f}:${lineNum}: interpolation \${${exprTrimmed}} in DML template`);
        }
      }
      // Also check for string-concatenation pattern: .prepare('...' + var + '...')
      // This is a single-line check (string concat SQL is rarely multi-line).
      const concatSqlRe = /\.(prepare|exec)\s*\(\s*['"][^'"]*['"]\s*\+/g;
      let cm: RegExpExecArray | null;
      while ((cm = concatSqlRe.exec(content)) !== null) {
        const lineNum = content.slice(0, cm.index).split('\n').length;
        const line = lines[lineNum - 1] || '';
        // Only flag if the concatenated string contains DML keywords.
        if (DML_RE.test(line)) {
          suspicious.push(`${f}:${lineNum}: string-concat in DML: ${line.trim()}`);
        }
      }
    }
    expect(suspicious, `Suspicious string-concatenated or interpolated DML in core:\n${suspicious.join('\n')}`).toEqual([]);
  });
});

// ===========================================================================
// SEC-BASE-5: Network & Config Isolation Guards
// Guards:
//   (a) core does not import node:http / node:https / undici / fetch (NET-1)
//   (b) pd-console server config does not default to 0.0.0.0 (NET-5)
//   (c) code_tool_hook config defaults to require_approval (CFG-4)
// ===========================================================================
describe('SEC-BASE-5: network & config isolation guards', () => {
  const REPO_ROOT = pathSync.resolve(__dirname, '../../../../..');

  it('core does not import node:http / node:https / undici / fetch for business', () => {
    // PRI-683: pi-ai-http-transport.ts is the registered exception
    // (io-seam-registry.json `pi-ai-http-transport` seam). It owns the LLM
    // transport's undici Agent config; requests still originate from pi-ai.
    const registryPath = pathSync.join(REPO_ROOT, 'packages', 'principles-core', 'io-seam-registry.json');
    const registry = JSON.parse(fsSync.readFileSync(registryPath, 'utf8')) as {
      seams: { name: string; files: string[] }[];
    };
    const registeredFiles = new Set<string>();
    for (const seam of registry.seams) {
      for (const file of seam.files) registeredFiles.add(file);
    }
    const coreDir = pathSync.join(REPO_ROOT, 'packages', 'principles-core', 'src');
    const files = fsSync.readdirSync(coreDir, { recursive: true, encoding: 'utf8' })
      .filter((f): f is string => typeof f === 'string' && f.endsWith('.ts') && !f.includes('__tests__'));
    const violations: string[] = [];
    for (const f of files) {
      const content = fsSync.readFileSync(pathSync.join(coreDir, f), 'utf8');
      const lines = content.split('\n');
      const isRegisteredSeam = registeredFiles.has(f.replace(/\\/g, '/'));
      lines.forEach((line, idx) => {
        if (/^import\s+type/.test(line.trim())) return;
        if (/from\s+['"]node:http['"]/.test(line) || /from\s+['"]node:https['"]/.test(line)
            || /from\s+['"]undici['"]/.test(line) || /from\s+['"]node-fetch['"]/.test(line)) {
          if (isRegisteredSeam) return;
          violations.push(`${f}:${idx + 1}: ${line.trim()}`);
        }
        if (!/^\s*(\/\/|\/\*|\*)/.test(line) && /\bfetch\s*\(/.test(line) && !/import/.test(line)) {
          if (isRegisteredSeam) return;
          violations.push(`${f}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations, `core should not import network modules (NET-1):\n${violations.join('\n')}`).toEqual([]);
  });

  it('pd-console server config does not default to 0.0.0.0', () => {
    const consoleDir = pathSync.join(REPO_ROOT, 'packages', 'pd-console', 'src');
    if (!fsSync.existsSync(consoleDir)) {
      // pd-console may not exist in this worktree — skip with explicit note
      console.warn('SEC-BASE-5: pd-console src dir not found, skipping bind_host check');
      return;
    }
    const files = fsSync.readdirSync(consoleDir, { recursive: true, encoding: 'utf8' })
      .filter((f): f is string => typeof f === 'string' && f.endsWith('.ts'));
    const violations: string[] = [];
    for (const f of files) {
      const content = fsSync.readFileSync(pathSync.join(consoleDir, f), 'utf8');
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        // rc-9-no-silent-fallback: previously used `!/comment/.test(line)` which
        // matched any line containing the substring "comment" (e.g. a variable
        // named `commentField`), silently skipping real 0.0.0.0 defaults.
        // Only skip genuine comment lines.
        const trimmed = line.trim();
        const isCommentLine = trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
        if (/host\s*[:=]\s*['"]0\.0\.0\.0['"]/.test(line) && !isCommentLine) {
          violations.push(`${f}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations, `pd-console should not default to 0.0.0.0 (NET-5):\n${violations.join('\n')}`).toEqual([]);
  });

  it('code_tool_hook config defaults to require_approval', () => {
    // rc-9-no-silent-fallback: this was previously `expect(true).toBe(true)`
    // (a tautology that always passed, giving false confidence). Now it fails
    // loud if the require_approval decision is removed from the codebase.
    // The `requireApproval` decision is enforced in gate.ts and is the
    // MVP-Core safety boundary for code_tool_hook.
    const pluginDir = pathSync.join(REPO_ROOT, 'packages', 'openclaw-plugin', 'src');
    const files = fsSync.readdirSync(pluginDir, { recursive: true, encoding: 'utf8' })
      .filter((f): f is string => typeof f === 'string' && f.endsWith('.ts') && !f.includes('__tests__'));
    let foundRequireApproval = false;
    for (const f of files) {
      const content = fsSync.readFileSync(pathSync.join(pluginDir, f), 'utf8');
      if (/code[_-]?tool[_-]?hook/i.test(content) && /require[_-]?approval/i.test(content)) {
        foundRequireApproval = true;
        break;
      }
    }
    expect(
      foundRequireApproval,
      'code_tool_hook should reference require_approval decision in openclaw-plugin src ' +
      '(expected in hooks/gate.ts). If removed, the code_tool_hook safety boundary is broken.',
    ).toBe(true);
  });
});

// ===========================================================================
// SPEC-PD-PIPELINE-SPINE-001 §4.2/§4.3 (PRI-1292 Phase 2A) — pipeline-spine
// assembly wiring guards.
//
// A new entry must not re-introduce hand-rolled host collaborator assembly
// (the drift that produced PRI-1230/1233, PRI-1265 and D1), and the cache-free
// runner bundle must stay free of bridgeCache contact so the CLI override
// paths (--runtime test-double / --no-intake, pain-retry dead-letter) can
// never pollute or be swallowed by the process-level cache.
// ===========================================================================
describe('SPEC-PD-PIPELINE-SPINE-001 Phase 2A: pipeline-spine assembly wiring', () => {
  const REPO_ROOT = pathSync.resolve(__dirname, '../../../../..');

  function readProductionSource(relFromPackages: string): string {
    return fsSync.readFileSync(pathSync.join(REPO_ROOT, 'packages', relFromPackages), 'utf8');
  }

  const MUST_USE_HOST_DEPS_RESOLVER = [
    // Migrated production assembly points.
    'pd-cli/src/commands/pain-record.ts',
    'openclaw-plugin/src/hooks/pain.ts',
    'openclaw-plugin/src/core/pain-service.ts',
    'host-runtime/src/diagnostician-auto-run.ts',
    'codex-adapter/src/worker/workspace-worker.ts',
    'workbuddy-adapter/src/worker/workspace-worker.ts',
    'pd-cli/src/commands/diagnose.ts',
    'pd-cli/src/commands/pain-retry.ts',
  ] as const;

  it('every migrated pipeline entry assembles collaborators via resolveWorkspacePipelineHostDeps', () => {
    const missing = MUST_USE_HOST_DEPS_RESOLVER.filter((rel) => {
      let src: string;
      try {
        src = readProductionSource(rel);
      } catch {
        return true;
      }
      return !src.includes('resolveWorkspacePipelineHostDeps');
    });
    expect(
      missing,
      `files that must call resolveWorkspacePipelineHostDeps but no longer do: ${missing.join(', ')}`,
    ).toEqual([]);
  });

  it('the codex/workbuddy workers and the auto-run no longer create per-call inline collaborators', () => {
    // The three host-runtime-consuming diagnostician entries previously built
    // their own createGovernanceTrajectoryTurnReader / createHostIntentDocReader /
    // isAutomaticPainSubmissionAuthorized closures per call (the double
    // authorization-instance defect). They must go through the resolver now.
    // The codex worker may KEEP createConsentLedgerSourceMaterialAuthorization:
    // its target-evidence reconcile is a separate consumption surface that
    // still constructs the port directly.
    for (const rel of [
      'host-runtime/src/diagnostician-auto-run.ts',
      'workbuddy-adapter/src/worker/workspace-worker.ts',
      'codex-adapter/src/worker/workspace-worker.ts',
    ] as const) {
      const src = readProductionSource(rel);
      expect(
        src.includes('createGovernanceTrajectoryTurnReader') || src.includes('createHostIntentDocReader'),
        `${rel} still hand-assembles trajectory/intent collaborators instead of resolveWorkspacePipelineHostDeps`,
      ).toBe(false);
    }
  });

  it('createDiagnosticianRunnerBundle never touches bridgeCache', () => {
    // SPEC §4.4: the bundle is the cache-free assembly shared by the cached
    // bridge, `pd diagnose run` and `pd pain retry`. Any bridgeCache contact
    // would let the CLI override paths pollute the process cache.
    const factorySrc = readProductionSource('principles-core/src/runtime/pain-signal-runtime-factory.ts');
    const bundleStart = factorySrc.indexOf('export async function createDiagnosticianRunnerBundle');
    expect(bundleStart, 'bundle factory must exist in pain-signal-runtime-factory.ts').toBeGreaterThan(-1);
    const bundleEnd = factorySrc.indexOf('async function constructBridge', bundleStart);
    expect(bundleEnd, 'constructBridge must follow the bundle in the factory file').toBeGreaterThan(bundleStart);
    const bundleBody = factorySrc.slice(bundleStart, bundleEnd);
    expect(bundleBody, 'bundle body must not reference bridgeCache').not.toContain('bridgeCache');
    expect(bundleBody, 'bundle body must not call createPainSignalBridge').not.toContain('createPainSignalBridge');
  });

  it('the two CLI commands assemble their runners through createDiagnosticianRunnerBundle', () => {
    for (const rel of [
      'pd-cli/src/commands/diagnose.ts',
      'pd-cli/src/commands/pain-retry.ts',
    ] as const) {
      const src = readProductionSource(rel);
      expect(
        src.includes('createDiagnosticianRunnerBundle'),
        `${rel} must assemble its diagnostician runner via createDiagnosticianRunnerBundle`,
      ).toBe(true);
    }
  });

  it('dependency direction: principles-core never depends on host-runtime, CLI, or concrete host adapters', () => {
    const pkg = JSON.parse(readProductionSource('principles-core/package.json')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const forbidden = ['@principles/host-runtime', '@principles/pd-cli', '@principles/codex-adapter', '@principles/workbuddy-adapter', 'principles-disciple'];
    const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    expect(forbidden.filter((name) => Object.hasOwn(allDeps, name))).toEqual([]);
    const coreSrc = readProductionSource('principles-core/src/runtime/pain-signal-runtime-factory.ts')
      + readProductionSource('principles-core/src/runtime/pain-to-principle-service.ts');
    for (const token of forbidden) expect(coreSrc).not.toContain(token);
  });

  it('dependency direction: host-runtime never depends on concrete host adapters', () => {
    const pkg = JSON.parse(readProductionSource('host-runtime/package.json')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const forbidden = ['@principles/codex-adapter', '@principles/workbuddy-adapter', 'principles-disciple'];
    const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    expect(forbidden.filter((name) => Object.hasOwn(allDeps, name))).toEqual([]);
  });

  it('OpenClaw hook entry does not assemble diagnostician runners', () => {
    for (const rel of [
      'openclaw-plugin/src/hooks/pain.ts',
    ] as const) {
      const src = readProductionSource(rel);
      expect(src.includes('createDiagnosticianRunnerBundle'), `${rel} must not assemble a runner locally`).toBe(false);
    }
  });

  it('one CLI execution context has one authoritative telemetry sink', () => {
    const diagnose = readProductionSource('pd-cli/src/commands/diagnose.ts');
    expect(diagnose).not.toContain('createWorkspaceTelemetryEmitter');
    expect((diagnose.match(/resolveWorkspacePipelineHostDeps\(/g) ?? []).length).toBe(1);
    expect(diagnose).toContain('telemetrySink: hostDeps.telemetrySink');
    expect(diagnose).toContain('const diagnoseTelemetry = hostDeps.telemetrySink');

    const retry = readProductionSource('pd-cli/src/commands/pain-retry.ts');
    expect(retry).not.toContain('createWorkspaceTelemetryEmitter');
    expect((retry.match(/resolveWorkspacePipelineHostDeps\(/g) ?? []).length).toBe(1);
    expect(retry).toContain('telemetrySink: hostDeps.telemetrySink');
  });

  it('normal runner construction sites pass all three executable collaborators from host deps', () => {
    for (const rel of ['pd-cli/src/commands/diagnose.ts', 'pd-cli/src/commands/pain-retry.ts'] as const) {
      const src = readProductionSource(rel);
      for (const token of [
        'intentDocReader: hostDeps.intentDocReader',
        'trajectoryTurnReader: hostDeps.trajectoryTurnReader',
        'sourceMaterialAuthorization: hostDeps.sourceMaterialAuthorization',
      ]) {
        expect(src, `${rel} missing ${token}`).toContain(token);
      }
    }
  });
});
// ===========================================================================
// SPEC-PD-PIPELINE-SPINE-001 §3.5.2 (PRI-1293 Phase 2B) — production
// construction-point whitelists for the four guarded constructor families:
//   A. Diagnostician runners (DiagRootCause/DiagDistiller/DiagRouter/Split)
//   B. Internalization peer runners (dreamer…rollout_reviewer)
//   C. PainSignalBridge
//   D. PainToPrincipleService
//
// A new production entry must not re-introduce hand-rolled Runner / Bridge /
// Service construction: internalization peer runners are constructed ONLY by
// `executeSelectedInternalizationTask` (the ONE shared single-step executor in
// host-runtime) and the explicit synchronous adversarial operator
// (`rulehost-pipeline-runner`, per §2.6 NOT merged into the lease orchestrator).
// The scan walks every packages/*/src/**/*.ts EXCLUDING test files, and the
// constructor regex is whitespace-tolerant so multi-line construction syntax
// (`new XxxRunner(\n  deps,\n)`) is still recognized. Every violation message
// carries the concrete file path, line, and construction type (EP-03 rc-9).
// Whitelist exceptions each have an explicit business reason recorded inline.
// ===========================================================================
describe('SPEC-PD-PIPELINE-SPINE-001 Phase 2B: production construction-point whitelists', () => {
  const REPO_ROOT_2B = pathSync.resolve(__dirname, '../../../../..');

  function readProductionSource2B(relFromPackages: string): string {
    return fsSync.readFileSync(pathSync.join(REPO_ROOT_2B, 'packages', relFromPackages), 'utf8');
  }

  /** Every production source file under packages/<pkg>/src, tests excluded. */
  function listProductionSourceFiles(): string[] {
    const packagesRoot = pathSync.join(REPO_ROOT_2B, 'packages');
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fsSync.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
          walk(pathSync.join(dir, entry.name));
          continue;
        }
        if (!entry.name.endsWith('.ts')) continue;
        if (entry.name.endsWith('.test.ts') || entry.name.endsWith('.d.ts')) continue;
        out.push(pathSync.join(dir, entry.name));
      }
    };
    for (const entry of fsSync.readdirSync(packagesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcRoot = pathSync.join(packagesRoot, entry.name, 'src');
      if (!fsSync.existsSync(srcRoot)) continue;
      walk(srcRoot);
    }
    return out;
  }

  function toRepoRel(absolutePath: string): string {
    return pathSync.relative(REPO_ROOT_2B, absolutePath).split(pathSync.sep).join('/');
  }

  /**
   * Multiline-tolerant construction scan: `\s+` / `\s*` also match newlines,
   * so a constructor invocation wrapped across lines is still one hit, with
   * the 1-based line of the `new` keyword.
   */
  function scanConstructions(
    files: readonly string[],
    pattern: RegExp,
  ): { file: string; line: number }[] {
    const hits: { file: string; line: number }[] = [];
    for (const file of files) {
      let src: string;
      try {
        src = fsSync.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const re = new RegExp(pattern.source, 'g');
      let match: RegExpExecArray | null;
      while ((match = re.exec(src)) !== null) {
        const line = src.slice(0, match.index).split('\n').length;
        hits.push({ file: toRepoRel(file), line });
      }
    }
    return hits;
  }

  function unauthorizedConstructions(
    hits: readonly { file: string; line: number }[],
    whitelist: readonly string[],
    constructionType: string,
  ): string[] {
    return hits
      .filter((hit) => !whitelist.includes(hit.file))
      .map((hit) =>
        `${constructionType} constructed at ${hit.file}:${hit.line} — outside the SPEC §3.5.2 whitelist. `
        + 'Route the entry through the shared assembly, or extend the whitelist with an Owner-approved business reason (never to silence CI).',
      );
  }

  const ALL_PRODUCTION_FILES = listProductionSourceFiles();

  // ── A. Diagnostician runners ─────────────────────────────────────────────
  const DIAGNOSTIC_RUNNER_CONSTRUCTION
    = /\bnew\s+(?:DiagRootCause|DiagDistiller|DiagRouter|SplitDiagnostician)Runner\s*\(/;
  const DIAGNOSTIC_RUNNER_WHITELIST = [
    // The ONE diagnostician bundle factory (cache-free createDiagnosticianRunnerBundle).
    'packages/principles-core/src/runtime/pain-signal-runtime-factory.ts',
    // Experiment/simulation harnesses that drive the split pipeline directly.
    'packages/pd-cli/src/services/synthetic-baseline-runner.ts',
    'packages/pd-cli/src/services/pain-flood-simulation-runner.ts',
  ];

  it('Phase 2B A: Diagnostician Runner constructions stay inside the §3.5.2 whitelist', () => {
    const hits = scanConstructions(ALL_PRODUCTION_FILES, DIAGNOSTIC_RUNNER_CONSTRUCTION);
    expect(hits.length, 'diagnostician runner constructions must still exist (the whitelist pins real sites, not an empty scan)').toBeGreaterThan(0);
    expect(
      unauthorizedConstructions(hits, DIAGNOSTIC_RUNNER_WHITELIST, 'DiagnosticianRunner (DiagRootCause/DiagDistiller/DiagRouter/SplitDiagnostician)'),
    ).toEqual([]);
  });

  // ── B. Internalization peer runners ─────────────────────────────────────
  const PEER_RUNNER_CONSTRUCTION
    = /\bnew\s+(?:Dreamer|Philosopher|Scribe|Artificer|Evaluator|RolloutReviewer)Runner\s*\(/;
  const PEER_RUNNER_WHITELIST = [
    // The ONE shared single-step executor (consumer cycle + run-once 收编点).
    // PRI-1301: the executor is its own module (pure move out of
    // internalization-consumer-cycle.ts) — the cycle module now contains ZERO
    // constructions by contract and is therefore deliberately NOT whitelisted:
    // any `new <Peer>Runner(` reappearing there is an unauthorized hit.
    'packages/host-runtime/src/internalization-task-executor.ts',
    // Explicit synchronous adversarial operator — NOT a lease orchestrator
    // (§2.6: never merged into runInternalizationConsumerCycle).
    'packages/pd-cli/src/services/rulehost-pipeline-runner.ts',
  ];
  // File-level whitelisting alone cannot stop a second construction site from
  // being added INSIDE a whitelisted file (bypassing the shared executor while
  // the guard stays green). Pin the exact construction count per whitelisted
  // file: any additional `new <Peer>Runner(` — even in these files — breaks
  // this test and forces an explicit, review-visible update of the pin.
  const PEER_RUNNER_CONSTRUCTION_COUNT_BY_FILE: Readonly<Record<string, number>> = {
    // Six factory branches — exactly one construction per peer runner kind.
    'packages/host-runtime/src/internalization-task-executor.ts': 6,
    // Synchronous pipeline stages: dreamer/philosopher/scribe/artificer/evaluator
    // (no RolloutReviewer — the operator terminates at the adversarial loop).
    'packages/pd-cli/src/services/rulehost-pipeline-runner.ts': 5,
  };

  it('Phase 2B B: Internalization peer Runner constructions stay inside the §3.5.2 whitelist', () => {
    const hits = scanConstructions(ALL_PRODUCTION_FILES, PEER_RUNNER_CONSTRUCTION);
    const byFile = new Map(hits.map((hit) => [hit.file, true]));
    // Positive assertions (EP-09): the executor still constructs all six
    // runners, and the rulehost operator keeps its own construction — a
    // "whitelist emptied by deleting constructions" must fail loudly too.
    for (const kind of ['Dreamer', 'Philosopher', 'Scribe', 'Artificer', 'Evaluator', 'RolloutReviewer']) {
      expect(
        new RegExp(`\\bnew\\s+${kind}Runner\\s*\\(`).test(readProductionSource2B('host-runtime/src/internalization-task-executor.ts')),
        `the shared executor must still construct ${kind}Runner inside internalization-task-executor.ts`,
      ).toBe(true);
    }
    expect(
      byFile.get('packages/pd-cli/src/services/rulehost-pipeline-runner.ts') === true,
      'rulehost-pipeline-runner must keep its explicit synchronous constructions (whitelisted operator)',
    ).toBe(true);
    expect(
      unauthorizedConstructions(hits, PEER_RUNNER_WHITELIST, 'PeerRunner (Dreamer/Philosopher/Scribe/Artificer/Evaluator/RolloutReviewer)'),
    ).toEqual([]);
    // Sole-constructor pin: the count inside each whitelisted file is exact.
    // A new construction site within the file is a whitelist-evading change
    // and must never land silently (update requires editing this pin, which
    // CODEOWNERS/review surfaces as an architecture decision).
    for (const [file, expectedCount] of Object.entries(PEER_RUNNER_CONSTRUCTION_COUNT_BY_FILE)) {
      const actualCount = hits.filter((hit) => hit.file === file).length;
      expect(
        actualCount,
        `${file} must keep exactly ${expectedCount} peer Runner construction(s) — found ${actualCount}. `
        + 'A new construction inside a whitelisted file bypasses the §3.5.2 sole-executor contract; '
        + 'remove it or justify the new site in the whitelist comment AND update this pin in the same PR.',
      ).toBe(expectedCount);
    }
  });

  // ── C. PainSignalBridge ─────────────────────────────────────────────────
  const PAIN_SIGNAL_BRIDGE_CONSTRUCTION = /\bnew\s+PainSignalBridge\s*\(/;
  const PAIN_SIGNAL_BRIDGE_WHITELIST = [
    'packages/principles-core/src/runtime/pain-signal-runtime-factory.ts',
    // Dead-letter replay branch — the runner MUST come from the cache-free
    // bundle (asserted below), never from a locally hand-rolled one.
    'packages/pd-cli/src/commands/pain-retry.ts',
    'packages/pd-cli/src/services/synthetic-baseline-runner.ts',
    'packages/pd-cli/src/services/pain-flood-simulation-runner.ts',
  ];

  it('Phase 2B C: PainSignalBridge constructions stay inside the §3.5.2 whitelist', () => {
    const hits = scanConstructions(ALL_PRODUCTION_FILES, PAIN_SIGNAL_BRIDGE_CONSTRUCTION);
    expect(hits.length).toBeGreaterThan(0);
    expect(
      unauthorizedConstructions(hits, PAIN_SIGNAL_BRIDGE_WHITELIST, 'PainSignalBridge'),
    ).toEqual([]);
    // The dead-letter exception is conditional on the bundle wiring.
    expect(
      readProductionSource2B('pd-cli/src/commands/pain-retry.ts'),
      'pain-retry dead-letter replay must assemble its runner via createDiagnosticianRunnerBundle',
    ).toContain('createDiagnosticianRunnerBundle');
  });

  // ── D. PainToPrincipleService ───────────────────────────────────────────
  const PAIN_TO_PRINCIPLE_SERVICE_CONSTRUCTION = /\bnew\s+PainToPrincipleService\s*\(/;
  const PAIN_TO_PRINCIPLE_SERVICE_WHITELIST = [
    'packages/pd-cli/src/commands/pain-record.ts',
    'packages/openclaw-plugin/src/core/pain-service.ts',
    // asyncMode: true — the two async fire-and-forget submission sites.
    'packages/host-runtime/src/governance-signal-admission.ts',
    'packages/principles-core/src/runtime/pain-submit-capability.ts',
  ];

  it('Phase 2B D: PainToPrincipleService constructions stay inside the §3.5.2 whitelist', () => {
    const hits = scanConstructions(ALL_PRODUCTION_FILES, PAIN_TO_PRINCIPLE_SERVICE_CONSTRUCTION);
    expect(hits.length).toBeGreaterThan(0);
    expect(
      unauthorizedConstructions(hits, PAIN_TO_PRINCIPLE_SERVICE_WHITELIST, 'PainToPrincipleService'),
    ).toEqual([]);
    // Non-asyncMode construction sites must assemble full dependencies via
    // the shared host deps resolver (§3.5.2 D rule; the two asyncMode sites
    // are exempt by contract).
    for (const rel of ['pd-cli/src/commands/pain-record.ts', 'openclaw-plugin/src/core/pain-service.ts'] as const) {
      expect(
        readProductionSource2B(rel),
        `${rel} constructs PainToPrincipleService synchronously — it must resolve full deps via resolveWorkspacePipelineHostDeps`,
      ).toContain('resolveWorkspacePipelineHostDeps');
    }
    for (const rel of ['host-runtime/src/governance-signal-admission.ts', 'principles-core/src/runtime/pain-submit-capability.ts'] as const) {
      expect(
        readProductionSource2B(rel),
        `${rel} must declare the asyncMode contract for its whitelisted construction`,
      ).toContain('asyncMode: true');
    }
  });

  // ── Package dependency direction (Phase 2B additions) ───────────────────
  it('Phase 2B: the shared executor file never imports pd-cli or concrete host adapters', () => {
    // PRI-1301: the executor moved to its own module; the dependency-direction
    // invariant applies to it AND stays on the consumer cycle (the executor's
    // caller) — neither host-runtime pipeline module may invert the direction.
    for (const rel of ['host-runtime/src/internalization-task-executor.ts', 'host-runtime/src/internalization-consumer-cycle.ts'] as const) {
      const executorSrc = readProductionSource2B(rel);
      for (const token of ['@principles/pd-cli', '@principles/codex-adapter', '@principles/workbuddy-adapter', 'packages/pd-cli']) {
        expect(executorSrc, `${rel} must not import ${token} (host-runtime → pd-cli is a forbidden direction)`).not.toContain(token);
      }
    }
    // Review hardening: the executor must not type-import its caller. The
    // evaluator catalog shape is owned by core (`EvaluatorRunnerOptions`),
    // while `ConsumerHostToolCatalog` remains the cycle's structural port type.
    expect(
      readProductionSource2B('host-runtime/src/internalization-task-executor.ts'),
      'executor must not depend on the consumer-cycle module for host tool catalog types',
    ).not.toContain('internalization-consumer-cycle.js');
  });

});

// ── SPEC-PD-RULE-POLICY-001 Requirement 22.1: no imports of the legacy code-execution path ──
describe('RulePolicyV2 legacy import constraint (Requirement 22.1)', () => {
  /** Module basenames of the Legacy_Code_Path; RulePolicyV2 files must never import them. */
  const LEGACY_MODULES: readonly string[] = [
    'rule-implementation-runtime',
    'refiner-rulehost-gate',
    'refiner-sandbox-wrapper',
    'rule-code-validator',
    'evidence-semantics-scanner',
    'rulecode-verification-obligations',
    'template-generator',
    'rule-host-adapter',
    'artificer-code-bearing',
    'artificer-l2-tool-contract',
  ];
  const packagesDir = pathSync.resolve(__dirname, '..', '..', '..', '..');

  /** Every module specifier a source file loads: static, type-only, re-export, dynamic and require. */
  function moduleSpecifiers(src: string): string[] {
    const patterns = [
      /\bfrom\s+['"]([^'"]+)['"]/g,
      /\bimport\s+['"]([^'"]+)['"]/g,
      /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
      /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    ];
    return patterns.flatMap((pattern) => [...src.matchAll(pattern)].map((match) => match[1] ?? ''));
  }

  function legacyModulesImportedBy(src: string): string[] {
    const imported = moduleSpecifiers(src).map((specifier) => {
      const base = specifier.split('/').pop() ?? '';
      return base.replace(/\.(?:[cm]?[jt]s)$/, '');
    });
    return LEGACY_MODULES.filter((legacy) => imported.includes(legacy));
  }

  function listTs(dir: string, accept: (name: string) => boolean): string[] {
    if (!fsSync.existsSync(dir)) return [];
    return fsSync.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = pathSync.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'dist' ? [] : listTs(full, accept);
      return entry.name.endsWith('.ts') && accept(entry.name) ? [full] : [];
    });
  }

  function rulePolicyFiles(): string[] {
    const core = pathSync.join(packagesDir, 'principles-core', 'src', 'runtime');
    const hostRuntimeNames = /^(?:production-policy-gate|rule-policy-.*|fact-assembler|mode-state-facts|session-write-targets)(?:\..*)?\.ts$/;
    return [
      ...listTs(pathSync.join(core, 'internalization', 'rule-policy'), () => true),
      ...listTs(pathSync.join(core, 'store', 'rule-policy'), () => true),
      ...listTs(pathSync.join(packagesDir, 'host-runtime', 'src'), (name) => hostRuntimeNames.test(name)),
      ...listTs(pathSync.join(packagesDir, 'pd-cli', 'src', 'commands'), (name) => /^mode[^/]*\.ts$/.test(name)),
      ...listTs(pathSync.join(packagesDir, 'pd-console', 'src'), (name) => /^(?:mode|rule-?policy)/i.test(name)),
    ];
  }

  it('recognises every import form of a legacy module and ignores unrelated ones', () => {
    const src = [
      "import { a } from './rule-implementation-runtime.js';",
      "import type { B } from '../x/refiner-rulehost-gate';",
      "export * from './rule-host-adapter.js';",
      "const c = await import('./template-generator.js');",
      "const d = require('./artificer-l2-tool-contract');",
      "import './rule-code-validator.js';",
      "import { ok } from './rule-policy-active.js';",
    ].join('\n');
    expect(legacyModulesImportedBy(src).sort()).toEqual([
      'artificer-l2-tool-contract',
      'refiner-rulehost-gate',
      'rule-code-validator',
      'rule-host-adapter',
      'rule-implementation-runtime',
      'template-generator',
    ]);
  });

  it('scans the RulePolicyV2 files in core, host-runtime and pd-cli', () => {
    const scanned = rulePolicyFiles().map((file) => pathSync.relative(packagesDir, file).replace(/\\/g, '/'));
    expect(scanned.some((file) => file.startsWith('principles-core/src/runtime/internalization/rule-policy/'))).toBe(true);
    expect(scanned.some((file) => file.startsWith('principles-core/src/runtime/store/rule-policy/'))).toBe(true);
    expect(scanned).toEqual(expect.arrayContaining([
      'host-runtime/src/production-policy-gate.ts',
      'host-runtime/src/rule-policy-active.ts',
      'host-runtime/src/fact-assembler.ts',
      'host-runtime/src/mode-state-facts.ts',
      'host-runtime/src/session-write-targets.ts',
      'pd-cli/src/commands/mode.ts',
    ]));
  });

  it('no RulePolicyV2 file imports a Legacy_Code_Path module', () => {
    const violations = rulePolicyFiles().flatMap((file) => legacyModulesImportedBy(fsSync.readFileSync(file, 'utf-8'))
      .map((legacy) => `${pathSync.relative(packagesDir, file).replace(/\\/g, '/')} imports ${legacy}`));
    expect(violations).toEqual([]);
  });
});
