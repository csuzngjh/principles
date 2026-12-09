/**
 * OpenClaw Tool Semantic Declaration — PRI-634-F Phase 1, revised in R2
 *
 * PURPOSE: the OpenClaw host layer of the Tool Semantic Registry. The raw
 * tool names derive from the ONE existing tool vocabulary in this package
 * (constants/tools.ts) so the host never maintains a second name list; only
 * the raw→canonicalKind axis is declared here.
 *
 * R2 REVIEW FIX, revised for the communication vocabulary: the declaration
 * covers real OpenClaw hook-facing tools that PD may govern or replay.
 * `hasHostTool` therefore means "this is a real host surface", not "a rule
 * matching this name can fire today". Production RuleHost admission is a
 * separate canonical-kind gate: write/execute/agent are currently admitted;
 * communicate is declared for golden replay construction but remains closed
 * until the candidate oracle justifies opening it. Read/search family names
 * stay OUT of the host layer because they are not a RulePolicy governance
 * surface; their semantic classification still resolves via the core baseline
 * (read_file/grep/glob/...) where history facts need it.
 *
 * Ownership (SPEC §5): core owns CanonicalKind + the host-neutral baseline
 * (generic LLM vocabulary); THIS module owns the OpenClaw raw tool names.
 * buildToolSemanticRegistry layers host mappings over the baseline (host wins
 * on conflict).
 *
 * Consumed by:
 *   - the internalization auto-consumer cycle (activation-gate replay parity)
 *   - hooks/gate.ts (production action snapshots)
 *   - core/rule-context-assembler.ts (production RuleContextV2 facts)
 *   - host-runtime/openclaw-host-runtime.ts (shared production gate)
 *
 * Fail loud at module load if the derived declaration is invalid — a broken
 * static declaration is a programming error, not a runtime condition (rc-3).
 *
 * OG-4 DELIBERATE OMISSION (2026-11-13): `pd_submit_pain` (the shared MCP
 * write tool) is NOT declared here. It is not an OpenClaw hook-facing tool
 * surface, and its payload carries no file target. There is still no canonical
 * kind that faithfully represents this non-file MCP mutation; it therefore
 * stays outside the host layer and resolves conservatively as `'other'` rather
 * than borrowing write or communicate semantics it does not have.
 */

import { buildToolSemanticRegistry, type CanonicalKind, type ToolSemanticMappingV1, type ToolSemanticRegistry, type WritePayloadFormat } from '@principles/core/runtime/internalization/tool-semantic-registry';
import { BASH_TOOL_NAMES, AGENT_TOOL_NAMES, COMMUNICATION_TOOL_NAMES, PATCH_WRITE_TOOL_NAMES, PLAIN_CONTENT_WRITE_TOOL_NAMES } from './tools.js';

function toMappings(
  names: readonly string[],
  canonicalKind: CanonicalKind,
  writePayloadFormat?: WritePayloadFormat,
): ToolSemanticMappingV1[] {
  return names.map((rawToolName) => ({
    rawToolName,
    canonicalKind,
    ...(writePayloadFormat !== undefined ? { writePayloadFormat } : {}),
  }));
}

// PRI-741: every entry below must be a real OpenClaw hook-facing tool name.
// Host declaration is existence evidence only; whether the canonical kind is
// currently admitted to production RuleHost evaluation is checked separately
// by reliability validation and the production route. Generic LLM vocabulary
// names (write_file, bash, delete_file, ...) were removed from
// constants/tools.ts — declaring them here let rules reference tools that can
// never fire.
//
// ADR-0030: `apply_patch` writes the `*** Begin Patch` envelope. The host
// declaration states that encoding even though this package has no consumer
// for it yet: an unset format is a plain-content claim, so a co-installed
// Codex declaration would otherwise make `mergeDeclarations()` fail.
export const OPENCLAW_TOOL_SEMANTIC_MAPPINGS: readonly ToolSemanticMappingV1[] = Object.freeze([
  ...toMappings(BASH_TOOL_NAMES, 'execute'),                         // exec
  ...toMappings(PLAIN_CONTENT_WRITE_TOOL_NAMES, 'write'),            // write, edit
  ...toMappings(PATCH_WRITE_TOOL_NAMES, 'write', 'file-header-patch'), // apply_patch
  ...toMappings(AGENT_TOOL_NAMES, 'agent'),                          // sessions_spawn
  ...toMappings(COMMUNICATION_TOOL_NAMES, 'communicate'),            // message, progress_card
]);

const builtRegistry = buildToolSemanticRegistry(OPENCLAW_TOOL_SEMANTIC_MAPPINGS);
if (!builtRegistry.ok) {
  throw new Error(
    `[PD] OpenClaw tool semantic declaration is invalid: ${builtRegistry.errors.join('; ')}`,
  );
}

/** The OpenClaw ToolSemanticRegistry — ONE instance shared by replay and production. */
export const OPENCLAW_TOOL_SEMANTICS: ToolSemanticRegistry = builtRegistry.registry;
