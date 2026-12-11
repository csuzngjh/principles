/**
 * RulePolicy-generation context projections shared by the Artificer and
 * Evaluator runners. This module intentionally carries no executable RuleCode
 * prompt contract: current generation uses the declarative P-5 policy prompt.
 */
import type { FormationCandidateProjection } from './formation-context.js';
import type { ToolSemanticMappingV1, ToolSemanticRegistry } from './tool-semantic-registry.js';

/** Bounded dreamer candidate-set context forwarded as generation evidence. */
export interface ArtificerDreamerContext {
  readonly candidates: readonly FormationCandidateProjection[];
  readonly differenceSummary: string;
  readonly omittedCandidateCount: number;
}

/** Read-only projection of the host tool semantic context for prompt/input DTOs. */
export interface ArtificerHostSemanticContext {
  readonly hostKinds: readonly string[];
  readonly tools: readonly ToolSemanticMappingV1[];
}

const HOST_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const HOST_KIND_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_PROJECTED_HOST_TOOLS = 64;

/** Build a bounded, prompt-safe host semantic projection from the authoritative registry. */
export function buildArtificerHostSemanticContext(
  registry: ToolSemanticRegistry,
  hostKinds: readonly string[] = [],
): ArtificerHostSemanticContext {
  return {
    hostKinds: hostKinds.filter((kind) => HOST_KIND_PATTERN.test(kind)),
    tools: registry
      .hostMappings()
      .filter((mapping) => HOST_NAME_PATTERN.test(mapping.rawToolName))
      .slice(0, MAX_PROJECTED_HOST_TOOLS),
  };
}
