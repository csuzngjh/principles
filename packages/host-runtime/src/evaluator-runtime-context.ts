/**
 * Evaluator Runtime Context — ONE resolver for the host tool-semantics
 * projection every HOST-NEUTRAL evaluator entry uses.
 *
 * WHY THIS EXISTS: PR #1495 wired the shared consumer cycle (in-host
 * auto-consumer / Codex worker) with production gateDeps + the host-threaded
 * tool registry, but the host-neutral CLI entries kept divergent wiring:
 *
 *
 * WHAT THIS MODULE IS NOT: it is not a second tool registry and not a new
 * authority. Host-threaded callers (the consumer cycle) keep passing their
 * live in-memory registry — the running host IS the authority for its own
 * session. Host-neutral callers omit it and the DURABLE workspace provenance
 * (`.pd/host-tool-semantics/<hostKind>.json`, persisted by every host on
 * startup) is resolved through the ONE resolver
 * (`resolveWorkspaceHostToolSemantics`). Unresolvable provenance is a
 * structured refusal — never a silent fallback to the core baseline (an
 * existence check against baseline names is a forged proof; ERR-114).
 *
 */

import {
  type ToolSemanticRegistry,
} from '@principles/core/runtime';
import { resolveWorkspaceHostToolSemantics } from './host-tool-semantic-resolver.js';

export interface EvaluatorRuntimeContextInput {
  /** Workspace root the replay normalizes paths against (projectDir). */
  readonly workspaceDir: string;
  /**
   * Host-threaded callers pass their live registry here (consumer-cycle
   * ports). Host-neutral CLI callers omit it — the durable workspace
   * declaration is resolved instead.
   */
  readonly toolSemantics?: ToolSemanticRegistry;
}

export type EvaluatorRuntimeContextResolution =
  | {
      readonly ok: true;
      /**
       * Registry snapshot used for evaluator prompt host-kind projection.
       */
      readonly registry: ToolSemanticRegistry;
      /** Host kind label(s) when known; the host-threaded path has none. */
      readonly hostKinds?: readonly string[];
    }
  | { readonly ok: false; readonly reason: string; readonly nextAction: string };

/**
 * Build the evaluator host-semantics context. RulePolicy evaluation is
 * deterministic and in-process; no RuleCode sandbox gate dependencies exist
 * here or in the evaluator runner.
 */
export function createEvaluatorRuntimeContext(input: EvaluatorRuntimeContextInput): EvaluatorRuntimeContextResolution {
  if (input.toolSemantics) {
    return {
      ok: true,
      registry: input.toolSemantics,
    };
  }
  const resolved = resolveWorkspaceHostToolSemantics(input.workspaceDir);
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason, nextAction: resolved.nextAction };
  }
  return {
    ok: true,
    registry: resolved.registry,
    hostKinds: resolved.hostKinds,
  };
}
