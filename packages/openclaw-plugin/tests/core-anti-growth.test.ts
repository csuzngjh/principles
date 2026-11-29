import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

// ── PRI-212: Plugin core anti-growth architecture guard ─────────────────────
//
// Prevents new unclassified files from being added to packages/openclaw-plugin/src/core/
// without explicit allowlisting. New pure domain logic MUST go to @principles/core.
//
// Baseline from PRI-211 inventory (2026-05-21).
// Reference: docs/archive/reviews/plugin-core-inventory-2026-05.md
//
// How to add a new file:
//   1. Is it pure domain logic? → add to @principles/core, NOT here
//   2. Is it a plugin I/O adapter/binding? → add to PLUGIN_IO_FILES
//      with a comment explaining why it belongs in plugin core
//   3. NEVER add to/from FROZEN_LEGACY (ADR-0005) — those must NOT be modified

describe('PRI-212 plugin core anti-growth guard', () => {
  // Category 1: Frozen Legacy (ADR-0005) — deleted in PRI-230
  const FROZEN_LEGACY = [
  ] as const;

  // Category 2: Pure domain logic with zero I/O imports — should migrate to @principles/core
  const ZERO_IMPORT_CANDIDATES = [
    'trajectory-types.ts',
    'profile.ts',
    'pd-task-types.ts',
    'evolution-types.ts',
    'empathy-types.ts',
    'correction-types.ts',
    'principle-compiler/template-generator.ts',
  ] as const;

  // Categories 3-5: Plugin I/O adapters, Do Not Move, I/O boundary
  const PLUGIN_IO_FILES = [
    // Thin adapter candidates
    'principle-internalization/principle-lifecycle-service.ts',
    // principle-tree-ledger-adapter.ts removed — orphan duplicate of the canonical
    // @principles/core/runtime adapter (PRI-459 consolidation completed).
    'principle-compiler/ledger-registrar.ts',
    'principle-compiler/code-validator.ts',
    'pd-task-service.ts',
    'principle-internalization/lifecycle-read-model.ts',
    'principle-internalization/filesystem-lifecycle-datasource.ts',
    'config-service.ts',
    'principle-compiler/index.ts',
    'principle-internalization/lifecycle-refresh.ts',
    // Do Not Move
    'event-log.ts',
    'path-resolver.ts',
    'init.ts',
    'workspace-context.ts',
    'reflection/reflection-context.ts',
    'bootstrap-rules.ts',
    // rule-host.ts removed (PRI-1208): the dead RuleHost path had no
    // production wiring; the shared gate in @principles/host-runtime is the
    // single decision kernel.
    'principle-training-state.ts',
    'hygiene/tracker.ts',
    'paths.ts',
    'workspace-dir-validation.ts',
    // P0-1 experiment isolation I/O boundary: resolves real paths (junctions,
    // symlinks, Windows case aliasing) to decide whether a workspace may be
    // used by an experiment instance. Depends on env + filesystem only; no
    // domain policy beyond the experiment-root contract.
    'experiment-workspace-guard.ts',
    'rule-implementation-runtime.ts',
    // detection-service.ts removed (Pain Phase 0): the Semantic detection
    // execution path was retired with its only caller (llm.ts detect call).
    'dictionary-service.ts',
    // I/O boundary
    'trajectory.ts',
    // PRI-482: Plugin I/O boundary — converts TrajectoryDatabase rows to
    // validated RuleHistoryWindow. Pure logic delegated to @principles/core.
    'rule-context-assembler.ts',
    // PRI-484: Plugin I/O boundary — assembles a BehaviorExamplePack for the
    // Artificer by reading pain lineage + trajectory from TrajectoryDatabase.
    // Pure logic (type + validator) lives in @principles/core.
    'behavior-example-pack-assembler.ts',
    'evolution-reducer.ts',
    'focus-history.ts',
    'replay-engine.ts',
    'pd-task-reconciler.ts',
    'correction-cue-learner.ts',
  // MVP core-loop closure (P0-B): live correction-cue store projection — reads
  // correction_keywords.json (I/O) and projects to core's UnifiedKeywordStore.
  'signal-keyword-store.ts',
    'principle-compiler/compiler.ts',
    'pain.ts',
    'config.ts',
    'code-implementation-storage.ts',
    'dictionary.ts',
    'system-logger.ts',
    // detection-funnel.ts removed (Pain Phase 0) with detection-service.ts.
    // Anonymous Product Telemetry v1 (PRI-595~603, ADR-0021): one-time-init
    // trigger shell wiring the host-neutral telemetry service (logic lives in
    // @principles/host-runtime product-telemetry) into the plugin lifecycle.
    'product-telemetry-trigger.ts',
    'migration.ts',
    'file-store.ts',
    'pd-task-store.ts',
    'empathy-keyword-matcher.ts',
    // SignalCollector: unified signal collection I/O host (correction + empathy merge).
    'signal-collector-host.ts',
    'session-tracker.ts',
    'principle-tree-ledger.ts',
    // evolution-logger.ts / evolution-engine.ts removed (PRI-737 legacy
    // evolution worker retirement; trace-id util moved to src/utils/trace-id.ts).
    'runtime-prompt-activation-reader.ts',
    'pd-config-loader.ts',
    'config-health.ts',  // PRI-346: conversation access check extracted to avoid circular imports
    // Security audit run-1 (gate-failopen-allow-on-state-corruption): plugin
    // I/O boundary — writes the durable degraded-enforcement marker under
    // ~/.pd/enforcement-health/ when the governance store is unavailable.
    // LOCKSTEP twin of packages/host-runtime/src/degraded-enforcement-marker.ts.
    'degraded-enforcement-marker.ts',
    // PRI-467: Plugin I/O boundary — reads .principles/INTENT.md with TTL+mtime
    // cache, delegates parsing/validation/hashing to @principles/core. Never throws.
    'intent-doc-reader.ts',
    // PRI-468: Plugin adapter implementing core IntentDocReader port — pure type
    // mapping from safeReadIntentDoc result to core IntentDocReadResult. No new I/O.
    'intent-doc-reader-adapter.ts',
    // SPEC-PD-PIPELINE-SPINE-001 §4.2 point 3 (PRI-1292 Phase 2A): the ONE
    // plugin PainToPrincipleService factory shared by the pain hook and the
    // /pd pain command. Plugin I/O boundary — binds WorkspaceContext (the
    // Gateway's in-process trajectory) and loadPdConfigForPlugin to the shared
    // resolveWorkspacePipelineHostDeps assembly; no new I/O beyond those
    // bindings.
    'pain-service.ts',
    // RuleCode safety containment I/O boundary — reads approved scope from
    // state.db and persists circuit isolation through the core safety store.
    'rulecode-safety-circuit.ts',
    // PRI-530: Principle receipt metadata reader — plugin I/O boundary
    // (readonly state.db joins resolving block copy attribution).
    'principle-receipt-metadata.ts',
    // PRI-531: receipt ledger writer (state.db inserts + retention sweep).
    'principle-application-ledger.ts',
    // PD v2 Phase 1 (ADR-0027): intervention evidence source adapter — builds
    // OpenClaw observations and appends them through the shared host-runtime
    // ingress. Never writes evidence tables directly; pure validation lives
    // in @principles/core (normalizer). Plugin I/O boundary, same family as
    // the receipt ledger writer above.
    'intervention-evidence-recorder.ts',
    // PRI-788 G4: 纠正信号检测健康度旁路观测 — 插件 I/O 边界（原子读写
    // <workspace>/.state/signal-health.json + mkdir + SYSTEM log 上报）。
    // 纯计数/跨日归零策略亦在此文件，但价值在于持久化契约而非领域逻辑。
    'signal-health.ts',
    // Gate 4 (PRI-1071): MCP binding writer — plugin I/O boundary. Writes the
    // PD-owned mcp-binding.json beside the plugin payload from the SAME
    // resolved workspace the hooks use (fs read/write + canonical runtime
    // path probe); the launcher consumes it fail-closed.
    'mcp-binding.ts',
    // PRI-1110: AA config identity acquisition. Plugin I/O boundary: resolves
    // the manifest of the artifact that actually loaded this module (fs read +
    // import.meta.url) and needs the host's declared rootDir for cross-checking.
    // Not pure domain logic — it cannot move to @principles/core because only
    // the plugin knows which artifact is executing. Also holds the bounded
    // in-memory invocation snapshot keyed by hookInvocationId.
    'adaptive-config-identity.ts',
    // SPEC-PD-TR-001 §4.1: plugin trigger shell — one unref'd interval per
    // workspace, scheduled from the existing per-workspace one-time init. All
    // engine logic lives in @principles/host-runtime; this file only wires the
    // host's logger into `scheduleTrajectoryRetention` (mirrors
    // product-telemetry-trigger.ts). Nothing runs at scheduling time.
    'trajectory-retention-trigger.ts',
    // E2E R3: correction anchoring needs the session's assistant turns and
    // tool calls (trajectory reads) to pick the turn that actually executed a
    // write, so this belongs to the plugin I/O boundary rather than core.
    'correction-anchor.ts',
    // PRI-1292 round 3: host effective-config I/O boundary. Reads OpenClaw's
    // JSON5/`$include` files read-only for the authorization gate; no domain
    // mutation or business policy beyond fail-closed transport compatibility.
    'openclaw-config-loader.ts',
    // PRI-1278: OpenClaw host tool declaration persistence — plugin I/O
    // boundary (writes .pd/host-tool-semantics/openclaw.json from code
    // constants). Extracted verbatim from the deleted Gateway auto-consumer
    // service; the declaration is a host fact the worker/pd-cli consume,
    // not consumer behavior.
    'openclaw-tool-declaration.ts',
    // P0 consent re-audit (Fix-A, 2026-11-29): unified conversation-capture
    // authorization — plugin I/O boundary. Reads the workspace consent ledger
    // via @principles/host-runtime readSourceMaterialAuthorization plus the
    // plugin host-config flag via config-health; every capture surface must
    // ask this ONE fail-closed authority (no per-hook weaker gate).
    'conversation-capture-auth.ts',
  ] as const;

  // Category 6: Test files
  const KNOWN_TEST_FILES = [
    '__tests__/focus-history.test.ts',
    'principle-compiler/__tests__/compiler-replay-gate.test.ts',
  ] as const;

  const ALL_KNOWN = [
    ...FROZEN_LEGACY,
    ...ZERO_IMPORT_CANDIDATES,
    ...PLUGIN_IO_FILES,
    ...KNOWN_TEST_FILES,
  ];

  function enumerateFiles(dir: string, prefix = ''): string[] {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = path.resolve(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...enumerateFiles(fullPath, relPath));
      } else if (entry.name.endsWith('.ts')) {
        files.push(relPath.replace(/\\/g, '/'));
      }
    }
    return files;
  }

  it('no new unclassified files in plugin core', () => {
    const coreDir = path.resolve(__dirname, '../src/core');
    const actualFiles = enumerateFiles(coreDir).sort();
    const expectedFiles = [...ALL_KNOWN].sort();

    const actualSet = new Set(actualFiles);
    const knownSet = new Set(expectedFiles);

    const unknownFiles = actualFiles.filter((f) => !knownSet.has(f));
    const missingFiles = expectedFiles.filter((f) => !actualSet.has(f));

    expect(unknownFiles, [
      `\nUnclassified files detected in packages/openclaw-plugin/src/core/:`,
      ...unknownFiles.map((f) => `  + ${f}`),
      ``,
      `New pure domain logic MUST go to @principles/core (packages/principles-core/).`,
      `Plugin I/O adapter additions must be explicitly allowlisted in`,
      `packages/openclaw-plugin/tests/core-anti-growth.test.ts`,
      `ADR-0005 frozen files must NOT be modified.`,
      `Reference: docs/archive/reviews/plugin-core-inventory-2026-05.md (PRI-211)`,
    ].join('\n')).toEqual([]);

    expect(missingFiles, [
      `\nBaseline files missing from packages/openclaw-plugin/src/core/:`,
      ...missingFiles.map((f) => `  - ${f}`),
      ``,
      `Missing baseline files may indicate:`,
      `  - File was moved or deleted (update inventory if intentional)`,
      `  - Stale-main rollback (ERR-012): rebase on latest origin/main`,
      `  - File was renamed (update inventory with new name)`,
    ].join('\n')).toEqual([]);
  });

  it('zero-import candidates are tracked for migration awareness', () => {
    expect(ZERO_IMPORT_CANDIDATES.length).toBeGreaterThan(0);
  });
});
